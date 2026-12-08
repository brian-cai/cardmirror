/**
 * Ask for a copy of a past session, and answer such a request
 * (pairing/copy-request.ts has the items and the wire).
 *
 * Asking: Join session → Past sessions → a team session this computer
 * wasn't in → Ask for a copy. The request goes by mail to whoever started
 * it (their send code rides in newer listings; else a contact with that
 * name), else to a contact who was in it.
 *
 * Answering: every window sees the request; only the focused one asks
 * about it (so a request isn't asked in five windows at once). Send a copy
 * reads this computer's history of the session and mails the document as
 * it ended, as an ordinary card item the requester can open or insert.
 * Not now keeps the request for later (any window asks again after
 * NOT_NOW_MS, or at the next launch). A request for a session this
 * computer has no history of is dropped with a toast.
 */

import { Slice } from 'prosemirror-model';
import { settings } from '../settings.js';
import { showToast } from '../toast.js';
import { showConfirm } from '../confirm-dialog.js';
import { getElectronHost } from '../host/index.js';
import { inboxStore, type InboxItem } from '../pairing/inbox-store.js';
import { relayClient as pairingRelayClient } from '../pairing/relay-client.js';
import { offerSharingSetup } from '../pairing/sharing-setup.js';
import {
  buildCopyRequestItem,
  copySources,
  parseCopyRequest,
  SESSION_COPY_ITEM_TYPE,
  SESSION_COPY_MIN_VERSION,
} from '../pairing/copy-request.js';
import { looksLikePairingCode, normalizePairingCode } from '../pairing/pairing-ids.js';

/** How long Not now holds a request back (across windows). */
export const NOT_NOW_MS = 4 * 60 * 60 * 1000;
/** A request this old is dropped unanswered. */
export const REQUEST_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** Bigger than this the relay can't carry it (its cap is 25 MiB sealed). */
const MAX_COPY_JSON_CHARS = 18 * 1024 * 1024;

const LATER_KEY = 'cm-copy-request-later';

// ── Asking ────────────────────────────────────────────────────────────

/** Rooms asked about in this app run (the button then says so). */
const asked = new Set<string>();

export function copyAlreadyAsked(roomId: string): boolean {
  return asked.has(roomId);
}

export interface AskableRow {
  roomId: string;
  name: string;
  startedBy: string;
  startedByCode?: string;
  people: string[];
  endedAt: number;
}

function myCode(): string {
  const code = normalizePairingCode(settings.get('pairingOwnCode'));
  return looksLikePairingCode(code) ? code : '';
}

export async function askForCopy(row: AskableRow): Promise<{ ok: boolean; message: string }> {
  const me = myCode();
  if (!me || !settings.get('pairingEnabled')) {
    void offerSharingSetup('Asking for a copy of a session');
    return { ok: false, message: 'Turn on card sharing first, so the copy can reach you.' };
  }
  const sources = copySources(row, settings.get('pairingPartners'), {
    code: me,
    name: settings.get('pairingDisplayName'),
  });
  const who = row.startedBy && row.startedBy !== 'A teammate' ? row.startedBy : 'whoever ran it';
  if (!sources.length) {
    return {
      ok: false,
      message: `Add ${who} to your contacts (Settings → Collaboration), then ask again.`,
    };
  }
  // Whoever started it, or (not known) everyone in it you have as a
  // contact: whoever answers first sends it.
  const targets = sources.some((s) => s.starter) ? sources.filter((s) => s.starter).slice(0, 1) : sources.slice(0, 5);
  const res = await pairingRelayClient.send(
    targets.map((t) => t.code),
    buildCopyRequestItem({ roomId: row.roomId, title: row.name, endedAt: row.endedAt }, settings.get('pairingDisplayName')),
    { minReceiverVersion: SESSION_COPY_MIN_VERSION, subject: `Copy of “${row.name}”?` },
  );
  if (res.ok === 0) return { ok: false, message: 'Couldn’t send the request. Check your connection and try again.' };
  asked.add(row.roomId);
  const names = targets.map((t) => t.name);
  const named = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
  return { ok: true, message: `Asked ${named}. The copy arrives in your Inbox when they send it.` };
}

// ── Answering ─────────────────────────────────────────────────────────

let installed = false;
let showing = false;

function laterMap(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(LATER_KEY) ?? '{}') as unknown;
    return raw && typeof raw === 'object' ? (raw as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function setLater(id: string, until: number): void {
  const now = Date.now();
  const m = Object.fromEntries(Object.entries(laterMap()).filter(([, t]) => typeof t === 'number' && t > now));
  m[id] = until;
  try {
    localStorage.setItem(LATER_KEY, JSON.stringify(m));
  } catch {
    /* storage off: Not now lasts for this window only */
  }
}

/** The next request to ask about now, or null. Pure. */
export function nextCopyRequest(
  items: readonly InboxItem[],
  later: Readonly<Record<string, number>>,
  now: number,
): InboxItem | null {
  return items.find((it) => !(later[it.id]! > now) && now - it.receivedAt <= REQUEST_MAX_AGE_MS) ?? null;
}

/** Install once per window (desktop). */
export function installCopyRequestHandler(): void {
  if (installed || !getElectronHost()) return;
  installed = true;
  const check = (): void => void maybeAsk();
  inboxStore.subscribe(check);
  window.addEventListener('focus', check);
  setTimeout(check, 3000);
}

async function maybeAsk(): Promise<void> {
  if (showing || !document.hasFocus()) return;
  const now = Date.now();
  const requests = inboxStore.copyRequests();
  // Expired or malformed requests go quietly.
  for (const it of requests) {
    if (now - it.receivedAt > REQUEST_MAX_AGE_MS || !parseCopyRequest(it)) void inboxStore.remove(it.id);
  }
  const item = nextCopyRequest(requests, laterMap(), now);
  if (!item) return;
  const req = parseCopyRequest(item);
  if (!req) return;
  showing = true;
  // Hold it in every window while this one asks.
  setLater(item.id, now + NOT_NOW_MS);
  try {
    await answer(item, req);
  } finally {
    showing = false;
  }
  setTimeout(() => void maybeAsk(), 0);
}

function senderLabel(item: InboxItem): { name: string; known: boolean } {
  const code = normalizePairingCode(item.senderCode);
  const partner = settings.get('pairingPartners').find((p) => normalizePairingCode(p.code) === code);
  if (partner) return { name: partner.name, known: true };
  return { name: item.senderName.trim() || 'Someone', known: false };
}

async function answer(item: InboxItem, req: { roomId: string; title: string; endedAt: number }): Promise<void> {
  const host = getElectronHost();
  const title = req.title || 'a co-editing session';
  const { name, known } = senderLabel(item);
  const envelope = host ? await host.readHistory({ roomId: req.roomId }).catch(() => null) : null;
  if (!envelope) {
    await inboxStore.remove(item.id);
    showToast(`${name} asked for a copy of “${title}”, but this computer doesn’t have it any more.`);
    return;
  }
  const ended = req.endedAt ? ` It ended ${new Date(req.endedAt).toLocaleDateString()}.` : '';
  const send = await showConfirm({
    title: 'Send a copy of a past session?',
    message:
      `${name}${known ? '' : ' (not in your contacts)'} asks for a copy of “${envelope.docTitle || title}”, ` +
      `the co-editing session as it ended.${ended} They get it in their Inbox as a new document.`,
    confirmLabel: 'Send a copy',
    cancelLabel: 'Not now',
    unsolicited: true,
  });
  if (!send) return; // held back NOT_NOW_MS (set before asking)
  try {
    const { latestVersion, snapshotFromEnvelope } = await import('./collab-history.js');
    const node = latestVersion(snapshotFromEnvelope(envelope));
    const sliceJson = new Slice(node.content, 0, 0).toJSON();
    if (JSON.stringify(sliceJson).length > MAX_COPY_JSON_CHARS) {
      showToast(`“${title}” is too big to send by mail. Save it from Join session → Past sessions → Open a copy and send the file.`);
      return;
    }
    const docTitle = envelope.docTitle || title;
    const res = await pairingRelayClient.send(
      [item.senderCode],
      { label: docTitle, type: SESSION_COPY_ITEM_TYPE, sliceJson },
      { minReceiverVersion: SESSION_COPY_MIN_VERSION, subject: `Copy of “${docTitle}”` },
    );
    if (res.ok === 0) {
      showToast(`Couldn’t send the copy to ${name}. It will ask again later.`);
      return;
    }
    await inboxStore.remove(item.id);
    showToast(`Sent ${name} a copy of “${docTitle}” ✓`);
  } catch (err) {
    console.error('[session-copy] failed to build the copy:', err);
    showToast('Couldn’t read that session’s history to make a copy.');
  }
}

export function __resetSessionCopyForTests(): void {
  asked.clear();
  installed = false;
  showing = false;
  try {
    localStorage.removeItem(LATER_KEY);
  } catch {
    /* none */
  }
}
