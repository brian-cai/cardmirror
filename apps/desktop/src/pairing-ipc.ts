/**
 * Pairing main-process bridge — cross-machine card sharing.
 *
 * The main process is the single owner of:
 *   - the X25519 keypair (this machine's identity; private key in userData,
 *     never exposed to a renderer or the relay);
 *   - the relay base URL + bearer token (baked build constants; settings and
 *     env overrides for self-hosted relays);
 *   - the background delivery channel — an SSE push stream with poll
 *     catch-up, or interval polling against legacy relays (one channel,
 *     shared by all windows);
 *   - the inbox of received cards (persisted to userData, broadcast to
 *     every window via `pairing:inbox-changed`).
 *
 * DELIVERY: the relay live-pushes new cards over `GET /relay/stream` (see
 * relay-stream.ts); on every (re)connect — and on wake-from-sleep — the
 * client runs one catch-up `GET /messages`, so the store-and-forward
 * guarantee is unchanged. Relays without the stream endpoint (404) get
 * today's interval polling for the whole session. Delivery is
 * at-least-once; the `consumed` / `rx-<msgId>` dedupe absorbs overlap
 * between push and catch-up.
 *
 * END-TO-END ENCRYPTED: every card is sealed to the recipient's public key
 * (sealed box; see pairing-crypto.ts) before it leaves this process, and the
 * host sees only an opaque ciphertext bundle plus a hashed routing code. The
 * sender identity, group label, schema version, and card content all live
 * INSIDE the ciphertext — the relay host can interpret none of it.
 *
 * Addressing is DIRECTED: each machine receives only its own routing code
 * and never sends to itself, so there is no self-echo and no delete race.
 *
 * The relay contract here is identical to the scouting-assistant `/relay` API,
 * so pointing at production is a one-line change to DEFAULT_RELAY_URL.
 */

import { app, BrowserWindow, ipcMain, net, powerMonitor } from 'electron';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import * as os from 'node:os';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createPairingKeystore, routingId, type PairingKeystore, type SealedBundle } from './pairing-crypto.js';
import { BUILT_IN_RELAY_TOKEN } from './pairing-build.js';
import { readRelayDetail, RelayStream } from './relay-stream.js';
import { createMailboxProofs } from './mailbox-proof.js';
import {
  entitlementIfValid,
  interpretConnectResponse,
  nextLapsedFlag,
  parseStoredEntitlement,
  renewalDue,
  type ConnectOutcome,
  type ConnectResponseBody,
  type EntitlementState,
  renewalRetryDelayMs,
} from './pairing-entitlement.js';

// Mirrors src/editor/relay-protocol.ts (the renderer's copy). Declared
// locally because this tsc's rootDir excludes src/ — a VALUE import
// from there breaks the desktop build (type-only imports are fine; see
// file-index-core.ts). Parity is pinned by relay-version-header.test.ts.
const RELAY_CLIENT_VERSION_HEADER = 'X-CardMirror-Version';
const RELAY_CLIENT_ROUTING_HEADER = 'X-CardMirror-Routing';
/** Relay info v1 (reference-docs/relay-info-v1.md): the only extra
 *  headers the renderer may hand us to send. */
const RELAY_EXT_HEADER_NAMES = ['X-Relay-Client', 'X-Relay-Install-Name', 'X-Relay-Install-Name-Prompt'];

/** Relay endpoint defaults. Resolution order (see relayUrl()/relayToken()):
 *  user settings (self-hosted relay) → env override → baked default. Env
 *  overrides point dev at the local mock, e.g.:
 *    PAIRING_RELAY_URL=http://127.0.0.1:3200 PAIRING_TOKEN=dev-pairing-token \
 *      npm run desktop:dev
 *
 *  The URL is not secret and is baked in. The TOKEN is NOT hard-coded here:
 *  this is a PUBLIC repo, so the real relay token is injected at build/run
 *  time via PAIRING_TOKEN (a packaged installer is built with that env set).
 *  It's only light gating anyway — the card payload is end-to-end encrypted,
 *  so the relay host can't read it.
 *
 *  NOTE: a double-clicked packaged app does not inherit shell env, so a
 *  distributed build must have PAIRING_TOKEN present in its BUILD env to bake
 *  the token into the artifact. For `desktop:dev` (launched from a shell) the
 *  env var is read directly at runtime. */
const DEFAULT_RELAY_URL =
  process.env.PAIRING_RELAY_URL || 'https://scouting-assistant.up.railway.app/relay';
const DEFAULT_RELAY_TOKEN = process.env.PAIRING_TOKEN || BUILT_IN_RELAY_TOKEN || 'dev-pairing-token';

interface PairingConfig {
  enabled: boolean;
  displayName: string;
  schemaVersion: string;
  /** Compatibility floor this build stamps on outgoing cards — the minimum
   *  receiver version that can read them. Blank = any version may receive. */
  minReceiverVersion: string;
  pollSeconds: number;
  /** Self-hosted relay base URL ('' = the official relay). */
  relayUrl: string;
  /** Bearer for a self-hosted relay ('' = the baked official token). */
  relayToken: string;
  /** Relay info v1 headers, built by the renderer (it owns the client id,
   *  the display name and the "show my name" setting). Sent only while a
   *  custom relay is set — see extHeaders(). */
  relayExtHeaders: Record<string, string>;
}

/** Keep only the relay-info header names, with printable-ASCII values
 *  (both are ASCII by construction: the install name is percent-encoded). */
function sanitizeExtHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const name of RELAY_EXT_HEADER_NAMES) {
    const v = (raw as Record<string, unknown>)[name];
    if (typeof v === 'string' && /^[\x21-\x7e]{1,200}$/.test(v)) out[name] = v;
  }
  return out;
}

/** The relay-info headers for a request: only to a relay the user
 *  configured, never the built-in one. */
function extHeaders(): Record<string, string> {
  return config.relayUrl.trim() ? config.relayExtHeaders : {};
}

/** Effective relay base URL: settings override → env/baked default.
 *  Exported for the plugin installer's allowlist fetch — same server,
 *  same self-hosted-override semantics, no token involved (the
 *  allowlist route is deliberately ungated). */
export function relayUrl(): string {
  const custom = config.relayUrl.trim().replace(/\/+$/, '');
  return custom || DEFAULT_RELAY_URL;
}

/** Effective bearer. This supplier is the single seam of the
 *  account-entitlement flow — everything (POST, GET, DELETE, stream)
 *  routes its Authorization through here. A valid stored entitlement is
 *  preferred for the OFFICIAL relay (which accepts it alongside the
 *  shared token while it runs ungated — linking gates nothing until
 *  relay-side enforcement flips); custom self-hosted relays always
 *  use their own token, never entitlements. */
function relayToken(): string {
  const custom = config.relayToken.trim();
  if (custom) return custom;
  if (!config.relayUrl.trim()) {
    const ent = validEntitlement();
    if (ent) return ent.entitlement;
  }
  return defaultTokenFor(config.relayUrl);
}

/** The built-in relay's shared token goes only to the built-in relay's
 *  host: a custom relay typed with no token gets none ('' — it answers
 *  401), never the shared one handed to whatever host was typed. */
export function defaultTokenFor(url: string): string {
  const typed = url.trim();
  if (!typed) return DEFAULT_RELAY_TOKEN;
  const host = (u: string): string => {
    try {
      return new URL(u).host.toLowerCase();
    } catch {
      return '';
    }
  };
  return host(typed) !== '' && host(typed) === host(DEFAULT_RELAY_URL) ? DEFAULT_RELAY_TOKEN : '';
}

/** Is there a relay this install can actually use? A custom relay, a
 *  Debate Decoded account, or a build with the built-in relay's token.
 *  Collaboration is on by default, so a fresh install with none of these
 *  stays quiet instead of polling the built-in relay with no credential. */
function relayUsable(): boolean {
  if (config.relayUrl.trim()) return true;
  if (validEntitlement()) return true;
  return DEFAULT_RELAY_TOKEN !== '' && DEFAULT_RELAY_TOKEN !== 'dev-pairing-token';
}

interface SendItem {
  label: string;
  type: string;
  sliceJson: unknown;
}

/** The plaintext sealed inside each message — never visible to the host. */
interface InnerPayload {
  schemaVersion?: string;
  /** Compatibility floor: the minimum receiver version that can read this card.
   *  Absent/blank = any version may receive it (the tolerant default). */
  minReceiverVersion?: string;
  senderCode?: string;
  senderName?: string;
  via?: string;
  /** One id per logical send, shared by its retries, so a retry whose
   *  first attempt actually landed doesn't show up twice. */
  sendId?: string;
  /** Optional subject of the send. Older receivers ignore the field. */
  subject?: string;
  item?: SendItem;
}

/** Same rule as src/editor/pairing/send-subject.ts (which this build
 *  root cannot import): one line, trimmed, capped. Parity is pinned by
 *  tests/desktop/pairing-subject-parity.test.ts. */
const SUBJECT_MAX_LENGTH = 120;
export function cleanSubject(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, SUBJECT_MAX_LENGTH);
}

interface InboxItem {
  id: string;
  label: string;
  type: string;
  sliceJson: unknown;
  senderName: string;
  senderCode: string;
  via?: string;
  subject?: string;
  /** The user's private note on this item (the Inbox). Local only. */
  note?: string;
  /** Moved to the Archive: kept, but out of the inbox and the pill. */
  archived?: boolean;
  /** The user's own tags on this item (the Inbox). Local only. */
  tags?: string[];
  receivedAt: number;
  read: boolean;
}

/** What the relay returns per stored message: routing metadata in the clear
 *  plus the opaque encrypted bundle. */
interface RelayMessage extends Partial<SealedBundle> {
  msgId: string;
  recipientCode?: string;
  sentAt?: number;
  receivedAt?: number;
}

let config: PairingConfig = {
  enabled: false,
  displayName: '',
  schemaVersion: 'unknown',
  minReceiverVersion: '',
  pollSeconds: 30,
  relayUrl: '',
  relayToken: '',
  relayExtHeaders: {},
};
/** Interval poller — legacy-relay fallback mode only. */
let pollTimer: ReturnType<typeof setInterval> | null = null;
/** Low-frequency belt-and-suspenders catch-up while streaming. */
let catchupTimer: ReturnType<typeof setInterval> | null = null;
/** Live push stream (null while disabled or in fallback-poll mode). */
let stream: RelayStream | null = null;
/** Relay base URL that 404'd on /stream this session — don't re-probe it
 *  on every settings change; a DIFFERENT URL gets a fresh probe. */
let streamUnsupportedUrl: string | null = null;
let polling = false;
/** msgIds already handled this session — guards against re-processing if a
 *  DELETE failed (the message would still be on the relay next poll), and
 *  absorbs push/catch-up overlap (at-least-once delivery). */
const consumed = new Set<string>();
/** Inner `sendId`s already added to the inbox this session — absorbs a
 *  send retry whose earlier attempt reached the relay after all. */
const consumedSends = new Set<string>();

/** Bad wifi can leave a request hanging for minutes; never let one
 *  wedge the poller (`polling` stays true until it settles). */
const POLL_TIMEOUT_MS = 20_000;
const SEND_TIMEOUT_MS = 20_000;
const ACK_TIMEOUT_MS = 15_000;
/** Send attempts per recipient, and the waits between them. Retried on
 *  network errors, timeouts, 408/429 and 5xx — never on other 4xx. */
const SEND_RETRY_DELAYS_MS = [1000, 3000, 8000];
/** Catch-up cadence floor while the push stream is up. A self-hosted
 *  relay is ours to poll (empty polls are bodyless 304s); the official
 *  relay is shared, so it keeps the gentler floor. */
const CATCHUP_FLOOR_CUSTOM_S = 30;
const CATCHUP_FLOOR_OFFICIAL_S = 300;
/** "Check now" requests (window focus) closer than this are folded. */
const POLL_NOW_MIN_GAP_MS = 10_000;
let lastPollStartedAt = 0;

// ── Keystore (this machine's X25519 identity) ────────────────────────

let keystore: PairingKeystore | null = null;
function ks(): PairingKeystore {
  if (!keystore) {
    keystore = createPairingKeystore(path.join(app.getPath('userData'), 'pairing-keys.json'));
  }
  return keystore;
}

// ── Blog-account entitlement (persisted; unenforced until gating) ─────

let entitlementState: EntitlementState | null = null;
let entitlementLoaded = false;
/** Guards against overlapping renewal calls. */
let renewing = false;
/** The relay 403'd a renewal — the linked membership is inactive. Kept
 *  in memory only: a restart re-discovers it within minutes via the
 *  renewal cadence, and the settings row reads it from accountStatus. */
let membershipLapsed = false;

function entitlementPath(): string {
  return path.join(app.getPath('userData'), 'pairing-entitlement.json');
}

async function ensureEntitlementLoaded(): Promise<void> {
  if (entitlementLoaded) return;
  entitlementLoaded = true;
  try {
    entitlementState = parseStoredEntitlement(
      JSON.parse(await fs.readFile(entitlementPath(), 'utf8')),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[pairing] Failed to read pairing-entitlement.json:', err);
    }
  }
}

async function persistEntitlement(): Promise<void> {
  try {
    if (entitlementState === null) {
      await fs.unlink(entitlementPath()).catch(() => {});
    } else {
      await fs.writeFile(entitlementPath(), JSON.stringify(entitlementState));
    }
  } catch (err) {
    console.warn('[pairing] Failed to persist entitlement:', err);
  }
}

function validEntitlement(): EntitlementState | null {
  return entitlementIfValid(entitlementState, Date.now());
}

function accountStatus(): {
  enabled: boolean;
  connected: boolean;
  expiresAt: number;
  email: string;
  lapsed: boolean;
} {
  return {
    // Always available on desktop. The renderer's settings row keys its
    // visibility off this flag, so an older renderer paired with this
    // main still behaves.
    enabled: true,
    connected: validEntitlement() !== null,
    expiresAt: entitlementState?.expiresAt ?? 0,
    email: entitlementState?.email ?? '',
    lapsed: membershipLapsed,
  };
}

function broadcastEntitlement(extra?: { evicted?: boolean; lapsed?: boolean }): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) {
      w.webContents.send('pairing:entitlement-changed', { ...accountStatus(), ...extra });
    }
  }
}

/** Machine name for the relay's seat picker: hostname + platform
 *  ("Anthonys-MacBook-Pro (macOS)"). Sent on every connect and renewal
 *  so seats bound before the field existed pick one up. */
function deviceLabel(): string {
  let host = '';
  try {
    host = os.hostname().replace(/\.local$/i, '');
  } catch {
    /* unavailable — the platform alone still helps */
  }
  const plat = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
  return `${host ? `${host} ` : ''}(${plat})`.slice(0, 64);
}

/** Earliest time the automatic renewal may try again (see
 *  renewalRetryDelayMs). A user-pasted code resets it. */
let renewNotBefore = 0;

async function connectAccount(
  connectCode: string,
  confirmEvict: boolean,
  evict?: string,
): Promise<ConnectOutcome> {
  await ensureEntitlementLoaded();
  // Code-less renewal must prove continuity: present the stored
  // entitlement (even a recently-expired one — the relay accepts a
  // 30-day grace) as the bearer. A bare routing code mints nothing.
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    [RELAY_CLIENT_VERSION_HEADER]: app.getVersion(),
  };
  if (!connectCode.trim() && entitlementState) {
    headers['Authorization'] = `Bearer ${entitlementState.entitlement}`;
  }
  let res: Response;
  try {
    res = await fetch(`${relayUrl()}/connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        connectCode: connectCode.trim(),
        routingCode: ks().ownRoutingId(),
        confirmEvict,
        // Seat picker: the machine the user chose to unlink (relay ≥
        // 2026-09-02; older relays ignore it and evict the oldest).
        ...(evict ? { evict } : {}),
        deviceLabel: deviceLabel(),
      }),
    });
  } catch (err) {
    console.warn('[pairing] connect failed:', err);
    return { ok: false, error: 'network' };
  }
  const body = (await res.json().catch(() => ({}))) as ConnectResponseBody;
  const { outcome, next, evicted } = interpretConnectResponse(res.status, body, entitlementState);
  renewNotBefore = Date.now() + renewalRetryDelayMs(outcome);
  const wasLapsed = membershipLapsed;
  membershipLapsed = nextLapsedFlag(membershipLapsed, outcome, evicted);
  if (next !== undefined) {
    entitlementState = next;
    await persistEntitlement();
    broadcastEntitlement(evicted ? { evicted: true } : undefined);
  } else if (membershipLapsed !== wasLapsed) {
    // No state change to announce, but the lapse flag moved — an open
    // settings dialog should show it without waiting for a reopen.
    broadcastEntitlement();
  }
  return outcome;
}

/** Best-effort server-side seat release for a user-initiated unlink.
 *  The entitlement (even one expired within the relay's 30-day renewal
 *  grace) proves this machine owns the seat — a bare routing code must
 *  never release one. Failures are logged and swallowed: the seat then
 *  stays held until an evict, which is all Disconnect ever did before
 *  this existed. */
async function releaseSeat(entitlement: string, routingCode = ks().ownRoutingId()): Promise<void> {
  try {
    const res = await fetch(`${relayUrl()}/disconnect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${entitlement}`,
        [RELAY_CLIENT_VERSION_HEADER]: app.getVersion(),
      },
      // `routingCode` is explicit because a regenerate names the OLD
      // routing id — the one the entitlement was minted for.
      body: JSON.stringify({ routingCode }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) console.log('[pairing] seat released server-side');
    else console.warn(`[pairing] seat release refused (${res.status}); seat stays until evicted`);
  } catch (err) {
    console.warn('[pairing] seat release failed (seat stays until evicted):', err);
  }
}

/** Renew the entitlement when it is inside its final 24h (or already
 *  expired). Code-less renewal — the relay refreshes active bindings
 *  freely; a 409 here means this machine's seat was taken. */
async function maybeRenewEntitlement(): Promise<void> {
  if (renewing || config.relayUrl.trim()) return;
  await ensureEntitlementLoaded();
  if (entitlementState === null) return;
  if (!renewalDue(entitlementState, Date.now())) return;
  if (Date.now() < renewNotBefore) return; // a refused renewal backs off (renewalRetryDelayMs)
  renewing = true;
  try {
    const outcome = await connectAccount('', false);
    if (outcome.ok) {
      console.log('[pairing] entitlement renewed');
    } else if (outcome.error === 'evicted') {
      console.warn('[pairing] this machine was unlinked from the blog account');
    } else if (outcome.error === 'subscription') {
      // connectAccount already flipped + broadcast the lapse flag.
      console.warn('[pairing] renewal refused: membership inactive');
    }
  } finally {
    renewing = false;
  }
}

// ── Inbox state (persisted, broadcast) ───────────────────────────────

let inbox: InboxItem[] = [];
/** The one load of pairing-inbox.json. Shared, so a message processed
 *  while the read is in flight waits for it — a bare "loaded" flag let
 *  that message land in the inbox and then be wiped when the read
 *  finished (two cards arriving together at launch lost one). */
let inboxLoad: Promise<void> | null = null;

function inboxPath(): string {
  return path.join(app.getPath('userData'), 'pairing-inbox.json');
}

function ensureInboxLoaded(): Promise<void> {
  inboxLoad ??= loadInbox();
  return inboxLoad;
}

async function loadInbox(): Promise<void> {
  try {
    const text = await fs.readFile(inboxPath(), 'utf8');
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.items)) {
      inbox = parsed.items.filter(
        (it: unknown): it is InboxItem =>
          !!it && typeof it === 'object' && typeof (it as InboxItem).id === 'string',
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[pairing] Failed to read pairing-inbox.json:', err);
    }
    inbox = [];
  }
}

let inboxWriteTail: Promise<void> = Promise.resolve();
function persistInbox(): Promise<void> {
  const snapshot = inbox;
  inboxWriteTail = inboxWriteTail.catch(() => {}).then(async () => {
    const finalPath = inboxPath();
    const tmpPath = `${finalPath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify({ version: 1, items: snapshot }));
    await fs.rename(tmpPath, finalPath);
  });
  return inboxWriteTail;
}

function broadcastInbox(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('pairing:inbox-changed', inbox);
  }
}

let lastUnauthorizedBroadcast = 0;
/** `detail`: the relay's own sentence, passed on only for a custom relay
 *  (an install-limit refusal says what to do — relay info v1); the
 *  built-in relay keeps the renderer's standard fix-path text. */
function broadcastUnauthorized(detail = ''): void {
  const now = Date.now();
  if (now - lastUnauthorizedBroadcast < 60_000) return; // at most once a minute
  lastUnauthorizedBroadcast = now;
  const info = config.relayUrl.trim() && detail ? { detail } : {};
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('pairing:unauthorized', info);
  }
}

function broadcastVersionMismatch(
  partnerVersion: string,
  localVersion: string,
  requiredVersion: string,
): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) {
      w.webContents.send('pairing:version-mismatch', {
        partnerVersion,
        localVersion,
        requiredVersion,
      });
    }
  }
}

/** Compare two semver-ish versions (`X.Y.Z` or `X.Y.Z-pre.N`). Returns <0 if
 *  `a` is older than `b`, 0 if equal, >0 if newer. A release with no pre-release
 *  ranks above the same core with one (`1.0.0` > `1.0.0-alpha.1`); numeric
 *  pre-release identifiers compare numerically (so `alpha.9` < `alpha.10`). */
function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = '', pre = ''] = v.trim().split('-');
    const nums = core.split('.').map((n) => parseInt(n, 10) || 0);
    return {
      nums: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0],
      pre: pre ? pre.split('.') : [],
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i]! - pb.nums[i]!;
  }
  // No pre-release outranks a pre-release on the same core.
  if (pa.pre.length === 0 && pb.pre.length > 0) return 1;
  if (pa.pre.length > 0 && pb.pre.length === 0) return -1;
  const n = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1; // fewer identifiers ranks lower
    if (y === undefined) return 1;
    const xnum = /^\d+$/.test(x);
    const ynum = /^\d+$/.test(y);
    if (xnum && ynum) {
      const d = parseInt(x, 10) - parseInt(y, 10);
      if (d !== 0) return d;
    } else if (xnum !== ynum) {
      return xnum ? -1 : 1; // numeric identifiers rank below alphanumeric
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

// ── Relay HTTP ───────────────────────────────────────────────────────

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  // Machine binding: when the bearer is our entitlement, name the
  // machine it was minted for. Never sent with the shared token or a
  // self-hosted relay's token — there is no `rc` claim to match, and a
  // strict self-hosted CORS setup shouldn't have to allow the header.
  const ent = validEntitlement();
  const usingEntitlement = ent !== null && relayToken() === ent.entitlement;
  return {
    Authorization: `Bearer ${relayToken()}`,
    [RELAY_CLIENT_VERSION_HEADER]: app.getVersion(),
    ...(usingEntitlement ? { [RELAY_CLIENT_ROUTING_HEADER]: ks().ownRoutingId() } : {}),
    ...extHeaders(),
    ...extra,
  };
}

/** Mailbox proof v2 / v1, on relays that offer it (mailbox-proof.ts). */
const proofs = createMailboxProofs({ signer: () => ks() });

function deleteMessage(msgId: string): void {
  const base = relayUrl();
  void (async () => {
    // A relay with mailbox proofs gets the recipient named and the proof;
    // any other relay, the base protocol's bare DELETE.
    // v2 binds the proof to this message id (as in the path, decoded).
    const proof = (await proofs.ensure(base, authHeaders())) ? proofs.headerFor(base, 'DELETE', undefined, msgId) : {};
    const named = Object.keys(proof).length ? `?recipient=${encodeURIComponent(ks().ownRoutingId())}` : '';
    const url = `${base}/messages/${encodeURIComponent(msgId)}${named}`;
    const res = await fetch(url, { method: 'DELETE', headers: authHeaders(proof), signal: AbortSignal.timeout(ACK_TIMEOUT_MS) });
    if (res.status === 403) proofs.forget(base);
    void res.body?.cancel().catch(() => {});
  })().catch((err) => {
    console.warn(`[pairing] DELETE ${msgId} failed:`, err);
  });
}

/** Last mailbox ETag — echoed as If-None-Match so empty polls come
 *  back as bodyless 304s (relays without the tag just ignore it). */
let lastPollTag = '';

/** Tell the windows how the relay answered a mailbox poll (status 0 = no
 *  answer), for the "relay isn't answering" bar. Only changes and failures
 *  are sent: a healthy relay polled all day sends one message. */
let lastOutcomeOk: boolean | null = null;
function broadcastRelayOutcome(base: string, status: number): void {
  const ok = status !== 0 && status < 500;
  if (ok && lastOutcomeOk === true) return;
  lastOutcomeOk = ok;
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('pairing:relay-outcome', { base, status });
  }
}

/** One catch-up/poll cycle: pull our mailbox and process it. */
async function pollOnce(): Promise<void> {
  if (polling || !config.enabled || !relayUsable()) return;
  void maybeRenewEntitlement();
  polling = true;
  lastPollStartedAt = Date.now();
  let answered = false;
  const base = relayUrl();
  try {
    await proofs.ensure(base, authHeaders());
    const url = `${base}/messages?recipient=${encodeURIComponent(ks().ownRoutingId())}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: authHeaders({ ...(lastPollTag ? { 'If-None-Match': lastPollTag } : {}), ...proofs.headerFor(base, 'GET') }),
      // Covers the body read below too (the signal stays attached).
      signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
    });
    answered = true;
    broadcastRelayOutcome(base, res.status);
    if (res.status === 304) return; // empty poll — bodyless (capacity, 2026-08-18)
    if (res.status === 401) {
      // Same surface as the stream's 401, with the relay's reason.
      const detail = await readRelayDetail(res);
      console.warn(`[pairing] GET inbox returned 401${detail ? `: ${detail}` : ''}`);
      broadcastUnauthorized(detail);
      return;
    }
    if (!res.ok) {
      if (res.status === 403) proofs.forget(base);
      console.warn(`[pairing] GET inbox returned ${res.status}`);
      return;
    }
    lastPollTag = res.headers.get('ETag') ?? '';
    const data = (await res.json()) as { messages?: RelayMessage[] };
    const messages = data.messages ?? [];
    if (messages.length === 0) return;
    await processMessages(messages);
  } catch (err) {
    console.warn('[pairing] poll error:', err);
    if (!answered) broadcastRelayOutcome(base, 0);
  } finally {
    polling = false;
  }
}

/** Decrypt + dedupe + inbox + ack one batch of relay messages. Shared by
 *  the poll path and the live stream (which delivers the same per-message
 *  shape one frame at a time). */
async function processMessages(messages: RelayMessage[]): Promise<void> {
  await ensureInboxLoaded();
  let changed = false;
  for (const m of messages) {
      if (!m || typeof m.msgId !== 'string') continue;
      if (consumed.has(m.msgId)) continue;
      consumed.add(m.msgId);

      // Decrypt the sealed bundle with our private key. A failure means it
      // wasn't really for us (or was sealed to a stale key of ours) — drop it.
      if (!m.epk || !m.iv || !m.ct || !m.tag) {
        deleteMessage(m.msgId);
        continue;
      }
      let inner: InnerPayload;
      try {
        inner = ks().open({ epk: m.epk, iv: m.iv, ct: m.ct, tag: m.tag }) as InnerPayload;
      } catch {
        console.warn('[pairing] could not decrypt a message; dropping');
        deleteMessage(m.msgId);
        continue;
      }

      // Compatibility floor (travels inside the ciphertext): a card may declare
      // the minimum receiver version that can safely read it. Reject ONLY when
      // that floor is set and we're older than it — a blank floor means any
      // version may receive, so cross-version sharing is tolerant by default.
      // Drop the rejected card, tell the UI, and clear it from the relay.
      const partnerVersion = inner.schemaVersion || 'unknown';
      const requiredMin = (inner.minReceiverVersion ?? '').trim();
      if (requiredMin && compareVersions(config.schemaVersion, requiredMin) < 0) {
        console.log(
          `[pairing] dropping card requiring >= ${requiredMin} ` +
            `(local ${config.schemaVersion}, from ${partnerVersion})`,
        );
        broadcastVersionMismatch(partnerVersion, config.schemaVersion, requiredMin);
        deleteMessage(m.msgId);
        continue;
      }

      const item = inner.item;
      if (!item || typeof item !== 'object') {
        deleteMessage(m.msgId);
        continue;
      }
      // Dedupe by source msgId so a failed DELETE can't double-add, and
      // by sendId so a retried send that landed twice adds once.
      const id = `rx-${m.msgId}`;
      const sendId = typeof inner.sendId === 'string' && inner.sendId ? inner.sendId : null;
      if (sendId && consumedSends.has(sendId)) {
        deleteMessage(m.msgId);
        continue;
      }
      if (sendId) consumedSends.add(sendId);
      if (!inbox.some((it) => it.id === id)) {
        inbox = [
          ...inbox,
          {
            id,
            label: typeof item.label === 'string' ? item.label : 'Card',
            type: typeof item.type === 'string' ? item.type : '',
            sliceJson: item.sliceJson,
            senderName: typeof inner.senderName === 'string' ? inner.senderName : '',
            senderCode: typeof inner.senderCode === 'string' ? inner.senderCode : '',
            via: typeof inner.via === 'string' && inner.via ? inner.via : undefined,
            ...(cleanSubject(inner.subject) ? { subject: cleanSubject(inner.subject) } : {}),
            receivedAt: Date.now(),
            read: false,
          },
        ];
        changed = true;
      }
      deleteMessage(m.msgId);
    }

  if (changed) {
    broadcastInbox();
    await persistInbox();
  }
}

// ── Delivery channel (push stream, poll catch-up, legacy fallback) ───

function stopDelivery(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (catchupTimer !== null) {
    clearInterval(catchupTimer);
    catchupTimer = null;
  }
  stream?.stop();
  stream = null;
}

/** Legacy mode — the relay has no /stream endpoint: today's interval
 *  polling, at the configured cadence. */
function startFallbackPolling(): void {
  if (pollTimer !== null) return;
  const ms = Math.max(5, config.pollSeconds) * 1000;
  console.log(`[pairing] polling every ${ms / 1000}s for ${ks().ownRoutingId()}`);
  void pollOnce();
  pollTimer = setInterval(() => void pollOnce(), ms);
}

/** (Re)start the delivery channel to match `config`. Push-first: open the
 *  SSE stream and run a catch-up poll on every (re)connect; a 404 from
 *  /stream marks this relay URL legacy for the session and switches to
 *  interval polling. While streaming, `pollSeconds` (floored to 5 min)
 *  paces a low-frequency belt-and-suspenders catch-up. */
function applyDelivery(): void {
  stopDelivery();
  if (!config.enabled || !relayUsable()) {
    console.log(config.enabled ? '[pairing] delivery off (no relay set up yet)' : '[pairing] delivery off');
    return;
  }
  if (streamUnsupportedUrl !== null && streamUnsupportedUrl === relayUrl()) {
    startFallbackPolling();
    return;
  }
  // Learn the relay's mailbox proofs early, so the stream's next connect carries one.
  void proofs.ensure(relayUrl(), authHeaders());
  void maybeRenewEntitlement();
  console.log(`[pairing] connecting push stream for ${ks().ownRoutingId()}`);
  stream = new RelayStream({
    url: () => `${relayUrl()}/stream?recipient=${encodeURIComponent(ks().ownRoutingId())}`,
    headers: () => authHeaders(proofs.headerFor(relayUrl(), 'STREAM')),
    label: 'pairing',
    callbacks: {
      onConnected: () => {
        console.log('[pairing] push stream connected; running catch-up poll');
        void pollOnce();
      },
      onMessage: (data) => {
        if (data && typeof (data as RelayMessage).msgId === 'string') {
          void processMessages([data as RelayMessage]).catch((err) => {
            console.warn('[pairing] stream message error:', err);
          });
        }
      },
      onUnsupported: () => {
        console.log('[pairing] relay has no /stream — falling back to interval polling');
        streamUnsupportedUrl = relayUrl();
        startFallbackPolling();
      },
      onUnauthorized: (detail) => {
        // A 401 means the relay rejected our credentials — a wrong
        // self-host token today, or (once gating enforces) a missing
        // subscription. Surface it to the user, throttled, so it never
        // spams: the two paths forward are connect an account or run
        // your own relay.
        console.warn(`[pairing] relay rejected our token (401)${detail ? `: ${detail}` : ''}`);
        broadcastUnauthorized(detail);
      },
    },
  });
  stream.start();
  const floor = config.relayUrl.trim() ? CATCHUP_FLOOR_CUSTOM_S : CATCHUP_FLOOR_OFFICIAL_S;
  const catchupMs = Math.max(config.pollSeconds, floor) * 1000;
  catchupTimer = setInterval(() => void pollOnce(), catchupMs);
}

/** POST one sealed bundle, retrying transient failures (bad wifi) with
 *  short waits. Resolves the final HTTP status, or 0 when the relay was
 *  never reached. The same body is resent: the receiver dedupes by its
 *  inner sendId. */
async function postWithRetry(gz: ReturnType<typeof gzipSync>): Promise<number> {
  let status = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${relayUrl()}/messages`, {
        method: 'POST',
        headers: authHeaders({
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        }),
        body: gz,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      void res.body?.cancel().catch(() => {});
      status = res.status;
      if (res.ok) return status;
      const transient = status === 408 || status === 429 || status >= 500;
      if (!transient) return status;
    } catch (err) {
      status = 0;
      console.warn(`[pairing] POST attempt ${attempt + 1} failed:`, (err as Error).message ?? err);
    }
    const wait = SEND_RETRY_DELAYS_MS[attempt];
    if (wait === undefined) return status;
    await new Promise((r) => setTimeout(r, wait));
  }
}

/** Run a catch-up now (a window regained focus, the network came
 *  back), folding requests that arrive in a burst. */
function pollSoon(): void {
  if (!config.enabled) return;
  if (Date.now() - lastPollStartedAt < POLL_NOW_MIN_GAP_MS) return;
  void pollOnce();
}

/** Network comes back (wifi rejoins) → reconnect the push stream right
 *  away instead of waiting out its backoff, and catch up. */
let netWatchTimer: ReturnType<typeof setInterval> | null = null;
function watchNetwork(): void {
  if (netWatchTimer !== null) return;
  let online = net.isOnline();
  netWatchTimer = setInterval(() => {
    const now = net.isOnline();
    if (now === online) return;
    online = now;
    if (!now || !config.enabled) return;
    console.log('[pairing] network back — refreshing delivery channel');
    if (stream) stream.restart();
    lastPollStartedAt = 0;
    void pollOnce();
  }, 3000);
  netWatchTimer.unref?.();
}

// ── IPC ──────────────────────────────────────────────────────────────

export function registerPairingIpc(): void {
  // Configure returns this machine's public CODE (its X25519 public key), so
  // the renderer can display it and the user can share it. The private key
  // stays in main.
  let configured = false;
  ipcMain.handle(
    'host:pairing-configure',
    (_event, cfg: Partial<PairingConfig>): { ownCode: string } => {
      const prev = config;
      config = {
        enabled: !!cfg?.enabled,
        displayName: typeof cfg?.displayName === 'string' ? cfg.displayName : '',
        schemaVersion: typeof cfg?.schemaVersion === 'string' ? cfg.schemaVersion : 'unknown',
        minReceiverVersion:
          typeof cfg?.minReceiverVersion === 'string' ? cfg.minReceiverVersion : '',
        pollSeconds:
          typeof cfg?.pollSeconds === 'number' && Number.isFinite(cfg.pollSeconds)
            ? cfg.pollSeconds
            : 30,
        relayUrl: typeof cfg?.relayUrl === 'string' ? cfg.relayUrl : '',
        relayToken: typeof cfg?.relayToken === 'string' ? cfg.relayToken : '',
        relayExtHeaders: sanitizeExtHeaders(cfg?.relayExtHeaders),
      };
      // Only materialize a keypair once the user actually turns sharing on,
      // so a fresh install that never enables it writes no key file.
      const ownCode = config.enabled ? ks().ownPublicCode() : '';
      // The renderer re-configures on EVERY settings change; only restart
      // the delivery channel when a field it depends on actually moved —
      // a display-name edit must not sever a live push stream.
      const deliveryChanged =
        !configured ||
        prev.enabled !== config.enabled ||
        prev.pollSeconds !== config.pollSeconds ||
        prev.relayUrl !== config.relayUrl ||
        prev.relayToken !== config.relayToken;
      configured = true;
      if (deliveryChanged) applyDelivery();
      // The relay records the install name from the mailbox requests, and a
      // live stream makes none until it reconnects (hours, often): a name set
      // mid-session would stay unknown to the relay until then. One catch-up
      // poll carries it now.
      else if (JSON.stringify(prev.relayExtHeaders) !== JSON.stringify(config.relayExtHeaders)) void pollOnce();
      return { ownCode };
    },
  );

  // Mint a fresh keypair (invalidates the old code for partners). Returns the
  // new public code and re-points delivery at the new routing code.
  // Rooms (collab sessions) run their HTTP/SSE client in the renderer;
  // hand it the same baked relay base + shared token card sharing uses,
  // as the LAST fallback after settings/dev-env. The rooms transport is
  // E2E encrypted, so the renderer holding the shared bearer token is
  // equivalent exposure to the web edition.
  ipcMain.handle(
    'host:collab-relay-defaults',
    async (): Promise<{ url: string; token: string; routingCode: string; usable: boolean }> => {
      // Await the entitlement load so the FIRST rooms fetch after launch
      // already carries the entitlement (and its routing code) instead of
      // racing the lazy file read and falling back to the shared token.
      await ensureEntitlementLoaded();
      const token = relayToken();
      const ent = validEntitlement();
      // routingCode only when the token IS the entitlement: it names the
      // machine for the relay's machine-binding check. ks() is only
      // touched in that case — an entitlement implies the keypair already
      // exists, so this never materializes a key file on an install that
      // never enabled sharing.
      const routingCode = ent !== null && token === ent.entitlement ? ks().ownRoutingId() : '';
      return { url: relayUrl(), token, routingCode, usable: relayUsable() };
    },
  );

  ipcMain.handle('host:pairing-regenerate-key', (): { ownCode: string } => {
    // The entitlement is bound to the OLD routing code — a new keypair
    // needs a fresh connect from the blog page. Capture the old identity
    // first: the seat release must name the routing id the entitlement
    // was minted for. Without the release the old seat stayed held and
    // the regenerated machine's re-link then evicted a machine the
    // member still uses (relay identity audit 2026-09-02).
    const oldRoutingId = ks().ownRoutingId();
    const oldEntitlement = entitlementState?.entitlement ?? '';
    const ownCode = ks().regenerate();
    consumed.clear();
    consumedSends.clear();
    if (entitlementState !== null || membershipLapsed) {
      entitlementState = null;
      membershipLapsed = false;
      renewNotBefore = 0;
      void persistEntitlement();
      broadcastEntitlement();
      if (oldEntitlement) void releaseSeat(oldEntitlement, oldRoutingId);
    }
    applyDelivery();
    return { ownCode };
  });

  // Blog-account entitlement surface. An entitlement gates nothing
  // while the relay runs ungated; enforcement is a server-side flip.
  ipcMain.handle(
    'host:pairing-connect-account',
    async (_e, payload: { connectCode: string; confirmEvict?: boolean; evict?: string }) => {
      if (typeof payload?.connectCode !== 'string' || !payload.connectCode.trim()) {
        return { ok: false, error: 'badCode' };
      }
      renewNotBefore = 0; // a person is acting — never held back by a backoff
      const evict = typeof payload.evict === 'string' && payload.evict.trim() ? payload.evict.trim() : undefined;
      return connectAccount(payload.connectCode, !!payload.confirmEvict, evict);
    },
  );
  // Mailbox proof (v2, else v1) for the renderer's team-list writes (its own entry
  // only): the private key stays here. The renderer names the relay and
  // token its (pinned) client uses; {} when that relay has no proofs.
  ipcMain.handle(
    'host:mailbox-proof',
    async (_e, payload: { baseUrl?: unknown; token?: unknown; method?: unknown; code?: unknown; body?: unknown }) => {
      const base = typeof payload?.baseUrl === 'string' ? payload.baseUrl.trim().replace(/\/+$/, '') : '';
      const token = typeof payload?.token === 'string' ? payload.token : '';
      const method = payload?.method === 'PUT' || payload?.method === 'DELETE' ? payload.method : '';
      if (!base || !token || !method || payload?.code !== ks().ownPublicCode()) return {};
      // v2 signs the PUT's exact body: the renderer sends the string it will send.
      const body = typeof payload?.body === 'string' ? payload.body : undefined;
      const info = await proofs.ensure(base, { Authorization: `Bearer ${token}`, [RELAY_CLIENT_VERSION_HEADER]: app.getVersion() });
      // A DELETE is `/team-directory/me?code=<this code>`: v2 binds the code.
      return info ? proofs.headerFor(base, method, body, method === 'DELETE' ? payload.code : undefined) : {};
    },
  );
  // Does a self-hosted relay accept us? One authenticated mailbox GET
  // (read-only: nothing is consumed) against the URL + token the settings
  // dialog is showing — passed in, so a just-typed value is checked
  // without racing the configure push. The account row greys out on a
  // pass: custom relays never use the account (see relayToken()).
  ipcMain.handle(
    'host:pairing-relay-check',
    async (_e, payload: { relayUrl?: unknown; relayToken?: unknown }) => {
      const url = typeof payload?.relayUrl === 'string' ? payload.relayUrl.trim().replace(/\/+$/, '') : '';
      if (!url) return { custom: false, ok: false, status: 0 };
      const token = (typeof payload.relayToken === 'string' ? payload.relayToken.trim() : '') || defaultTokenFor(url);
      // No token for this host: nothing to check, and nothing is sent.
      if (!token) return { custom: true, ok: false, status: 401 };
      try {
        const res = await fetch(`${url}/messages?recipient=${encodeURIComponent(ks().ownRoutingId())}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            [RELAY_CLIENT_VERSION_HEADER]: app.getVersion(),
            ...config.relayExtHeaders, // always a custom relay here
          },
          signal: AbortSignal.timeout(8000),
        });
        void res.body?.cancel().catch(() => {});
        return { custom: true, ok: res.ok || res.status === 304, status: res.status };
      } catch {
        return { custom: true, ok: false, status: 0 };
      }
    },
  );
  ipcMain.handle('host:pairing-account-status', async () => {
    await ensureEntitlementLoaded();
    return accountStatus();
  });
  ipcMain.handle('host:pairing-disconnect-account', async () => {
    await ensureEntitlementLoaded();
    if (entitlementState !== null || membershipLapsed) {
      const entitlement = entitlementState?.entitlement ?? '';
      entitlementState = null;
      membershipLapsed = false;
      renewNotBefore = 0;
      await persistEntitlement();
      broadcastEntitlement();
      // Release the seat server-side AFTER the local wipe (so a quick
      // re-connect can't be clobbered by a slow release) and best-effort:
      // offline / an older relay just leaves the seat held until an
      // evict — exactly the pre-release behavior (field report
      // 2026-08-27: unlinked machines kept holding seats).
      if (entitlement) void releaseSeat(entitlement);
    }
    return accountStatus();
  });

  // Wake-from-sleep: the stream's socket may be silently dead — force a
  // prompt reconnect (whose hello triggers the catch-up poll). In
  // fallback-poll mode just poll immediately instead of waiting a cycle.
  watchNetwork();
  ipcMain.handle('host:pairing-poll-now', () => {
    pollSoon();
  });

  powerMonitor.on('resume', () => {
    // Renderers first (collab session streams restart themselves) —
    // NOT gated on pairing being enabled.
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('host:power-resumed');
    }
    if (!config.enabled) return;
    console.log('[pairing] system resumed — refreshing delivery channel');
    if (stream) stream.restart();
    else void pollOnce();
  });

  ipcMain.handle(
    'host:pairing-send',
    async (
      _event,
      payload: {
        recipientCodes: string[];
        item: SendItem;
        via?: string;
        minReceiverVersion?: string;
        subject?: string;
      },
    ): Promise<{ ok: number; fail: number; authFail: number }> => {
      const targets = Array.isArray(payload?.recipientCodes)
        ? Array.from(new Set(payload.recipientCodes.filter((c) => typeof c === 'string' && c)))
        : [];
      if (targets.length === 0 || !payload?.item) {
        return { ok: 0, fail: targets.length, authFail: 0 };
      }
      const senderCode = ks().ownPublicCode();
      let ok = 0;
      let fail = 0;
      /** How many of `fail` were the relay DECLINING our credentials
       *  (401/403) rather than an outage — the renderer names the fix
       *  instead of "couldn't reach". Inert while the relay is ungated. */
      let authFail = 0;
      await Promise.all(
        targets.map(async (recipientPublicCode) => {
          try {
            // Seal everything-but-routing to the recipient's public key.
            // Per-message floor (session invites) beats the config-level
            // card floor; blank still means tolerant.
            const floor =
              typeof payload.minReceiverVersion === 'string' && payload.minReceiverVersion.trim()
                ? payload.minReceiverVersion.trim()
                : config.minReceiverVersion;
            const inner: InnerPayload = {
              schemaVersion: config.schemaVersion,
              // Omit when blank so the payload stays minimal and older receivers
              // never see an unexpected field; absent = tolerant.
              minReceiverVersion: floor || undefined,
              senderCode,
              senderName: config.displayName,
              via: payload.via,
              sendId: randomUUID(),
              // Omitted when blank: a send with no subject is byte-for-byte
              // what it was before subjects existed.
              subject: cleanSubject(payload.subject) || undefined,
              item: {
                label: payload.item.label,
                type: payload.item.type,
                sliceJson: payload.item.sliceJson,
              },
            };
            const bundle = ks().seal(inner, recipientPublicCode);
            const body = {
              v: 1 as const,
              recipientCode: routingId(recipientPublicCode),
              sentAt: Date.now(),
              ...bundle,
            };
            const gz = gzipSync(Buffer.from(JSON.stringify(body), 'utf8'));
            const status = await postWithRetry(gz);
            if (status >= 200 && status < 300) ok++;
            else {
              fail++;
              if (status === 401 || status === 403) authFail++;
              console.warn(`[pairing] POST ${status ? `returned ${status}` : 'failed (network)'}`);
            }
          } catch (err) {
            fail++;
            console.warn('[pairing] send failed:', err);
          }
        }),
      );
      return { ok, fail, authFail };
    },
  );

  ipcMain.handle('host:pairing-inbox-list', async () => {
    await ensureInboxLoaded();
    return inbox;
  });

  ipcMain.handle('host:pairing-inbox-remove', async (_event, id: string) => {
    if (typeof id !== 'string' || !id) return;
    await ensureInboxLoaded();
    const next = inbox.filter((it) => it.id !== id);
    if (next.length === inbox.length) return;
    inbox = next;
    broadcastInbox();
    await persistInbox();
  });

  // Clear empties the INBOX; archived items stay (that is what the
  // Archive is for).
  ipcMain.handle('host:pairing-inbox-clear', async () => {
    await ensureInboxLoaded();
    const kept = inbox.filter((it) => it.archived === true);
    if (kept.length === inbox.length) return;
    inbox = kept;
    broadcastInbox();
    await persistInbox();
  });

  // The user's tags on one item (the Inbox). The renderer cleans them
  // (inbox-store.ts `cleanInboxTags`); this keeps only sane strings so a
  // bad call cannot bloat the file. An empty list removes them.
  ipcMain.handle('host:pairing-inbox-set-tags', async (_event, id: string, raw: unknown) => {
    if (typeof id !== 'string' || !id) return;
    await ensureInboxLoaded();
    const tags = Array.isArray(raw)
      ? raw
          .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
          .map((t) => t.slice(0, 40))
          .slice(0, 30)
      : [];
    const item = inbox.find((it) => it.id === id);
    if (!item || JSON.stringify(item.tags ?? []) === JSON.stringify(tags)) return;
    inbox = inbox.map((it) => {
      if (it.id !== id) return it;
      const { tags: _old, ...rest } = it;
      return tags.length > 0 ? { ...rest, tags } : rest;
    });
    broadcastInbox();
    await persistInbox();
  });

  // Move one item to the Archive (also marks it read) or back.
  ipcMain.handle('host:pairing-inbox-set-archived', async (_event, id: string, archived: unknown) => {
    if (typeof id !== 'string' || !id) return;
    await ensureInboxLoaded();
    const to = archived === true;
    const item = inbox.find((it) => it.id === id);
    if (!item || (item.archived === true) === to) return;
    inbox = inbox.map((it) => {
      if (it.id !== id) return it;
      const { archived: _old, ...rest } = it;
      return to ? { ...rest, archived: true, read: true } : rest;
    });
    broadcastInbox();
    await persistInbox();
  });

  ipcMain.handle('host:pairing-inbox-mark-read', async () => {
    await ensureInboxLoaded();
    if (!inbox.some((it) => !it.read)) return;
    inbox = inbox.map((it) => (it.read ? it : { ...it, read: true }));
    broadcastInbox();
    await persistInbox();
  });

  // One card (inserted into a document). Same shape as mark-all: no
  // change → no broadcast, no write.
  ipcMain.handle('host:pairing-inbox-mark-read-one', async (_event, id: string) => {
    if (typeof id !== 'string' || !id) return;
    await ensureInboxLoaded();
    if (!inbox.some((it) => it.id === id && !it.read)) return;
    inbox = inbox.map((it) => (it.id === id ? { ...it, read: true } : it));
    broadcastInbox();
    await persistInbox();
  });

  // The user's own name for one item (the Inbox's subject field): it
  // replaces the sender's subject on this machine. Empty removes it.
  ipcMain.handle('host:pairing-inbox-set-subject', async (_event, id: string, raw: unknown) => {
    if (typeof id !== 'string' || !id) return;
    await ensureInboxLoaded();
    const subject = cleanSubject(raw);
    const item = inbox.find((it) => it.id === id);
    if (!item || (item.subject ?? '') === subject) return;
    inbox = inbox.map((it) => {
      if (it.id !== id) return it;
      const { subject: _old, ...rest } = it;
      return subject ? { ...rest, subject } : rest;
    });
    broadcastInbox();
    await persistInbox();
  });

  // The user's private note on one item (the Inbox). Empty removes it.
  // Same shape as the others: no change → no broadcast, no write.
  ipcMain.handle('host:pairing-inbox-set-note', async (_event, id: string, raw: unknown) => {
    if (typeof id !== 'string' || !id) return;
    await ensureInboxLoaded();
    const note = typeof raw === 'string' ? raw.replace(/\s+$/, '').slice(0, 4000) : '';
    const item = inbox.find((it) => it.id === id);
    if (!item || (item.note ?? '') === note) return;
    inbox = inbox.map((it) => {
      if (it.id !== id) return it;
      const { note: _old, ...rest } = it;
      return note ? { ...rest, note } : rest;
    });
    broadcastInbox();
    await persistInbox();
  });
}
