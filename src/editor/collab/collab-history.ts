/**
 * Session history files — the durable record behind Recover Previous
 * Version.
 *
 * Co-editing gives each participant undo over only their OWN changes,
 * so a session that gets wrecked (a bad merge, a hostile joiner) has no
 * recovery path once it ends: the session record is deleted on
 * Leave/End/tombstone by design (it exists for CRASH recovery — see
 * collab-persist), `.cmir` files carry no CRDT history, and the relay
 * compacts and tombstones its copy. This module writes a separate
 * `{roomId}.cmir-history` file into the crash-journals folder that
 * SURVIVES session end — deliberately including a remote tombstone,
 * since a deliberate attacker can end the session for everyone.
 *
 * The file is a full Loro snapshot (state + complete oplog) in a JSON
 * envelope. Because the CRDT never records wall-clock time
 * (`setRecordTimestamp` is off — turning it on would grow every change
 * and publish per-peer edit times to the room), the envelope carries
 * LOCAL observation times: each write notes how far every peer's op
 * counter had advanced by that moment. The version list derives its
 * timestamps from those observations, so nothing about the shared
 * document changes.
 *
 * Recovery never touches the live session: a chosen version is checked
 * out on a scratch LoroDoc built from the file and opened as a new
 * unsaved document. See collab-recover-ui.ts for the flow.
 */

import { LoroDoc } from 'loro-crdt';
import { createNodeFromLoroObj } from 'loro-prosemirror';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import { getElectronHost } from '../host/index.js';
import type {
  HistoryAppendWrite,
  HistoryChangeTime,
  HistoryEnvelope,
  HistoryEnvelopeWrite,
  HistoryInfo,
} from '../host/types.js';
import type { VersionVector } from 'loro-crdt';
import { base64ToBytes } from './collab-crypto.js';
import { configTextStyle, type CollabSession } from './collab-session.js';

/** Write cadence. Deliberately slower than the session record's 2.5s:
 *  each write is a full snapshot (~the document's own size), and losing
 *  the last few seconds of history is acceptable for a feature whose
 *  job is recovering from vandalism, not from crashes. Huge documents
 *  slow down further — exportSnapshot is a synchronous wasm call on the
 *  renderer (measured 0.3-0.8s on a 20 MB tournament master), so the
 *  remaining per-write hitch is paid once a minute there, not thrice. */
const HISTORY_PERSIST_MS = 20_000;
const HISTORY_PERSIST_SLOW_MS = 60_000;
const BIG_SNAPSHOT_BYTES = 4 * 1024 * 1024;
/** Appended changes below this never force a full snapshot. */
const APPEND_COMPACT_MIN_BYTES = 2 * 1024 * 1024;
/** First write waits out the session-start critical path: hosting a
 *  big document already freezes the renderer seeding the CRDT, and the
 *  attach-time snapshot+write added ~1s on top of it. Nothing is lost
 *  by waiting — crash safety is collab-persist's job, and pagehide
 *  still forces a write if the window closes sooner. */
const INITIAL_WRITE_DELAY_MS = 8_000;

/** Idle gap that starts a new group in the version list. */
export const HISTORY_GROUP_GAP_MS = 60_000;

export interface HistoryHandle {
  /** Force a write now (the recover dialog flushes before reading). */
  flush(): Promise<void>;
  /** Stop writing. NEVER deletes the file — retention is the point. */
  dispose(): void;
}

/** Live handles by roomId, so the dialog can flush the focused
 *  session's file without threading the handle through the UI. */
const liveHandles = new Map<string, HistoryHandle>();

export function historyHandleFor(roomId: string): HistoryHandle | null {
  return liveHandles.get(roomId) ?? null;
}

/** The slice of the host the writer needs — injectable for tests. */
export interface HistoryHostLike {
  writeHistory(envelope: HistoryEnvelopeWrite): Promise<void>;
  /** Append the changes since the last write (desktop). Without it every
   *  write is a full snapshot. */
  appendHistory?(entry: HistoryAppendWrite): Promise<void>;
  readHistory(target: { roomId?: string; path?: string }): Promise<HistoryEnvelope | null>;
}

export function attachSessionHistory(
  session: CollabSession,
  getDocTitle: () => string,
  hostForTests?: HistoryHostLike,
  opts: {
    onFailure?: (consecutive: number) => void;
    /** What the Join dialog's Past sessions shows: who is here now (peer
     *  ids are Loro peers), this user's name, the local file. */
    describe?: () => SessionDescription;
  } = {},
): HistoryHandle {
  const host: HistoryHostLike | null = hostForTests ?? getElectronHost();
  let disposed = false;
  // Set synchronously by dispose(): an in-flight write's finally must not
  // re-arm the schedule while the dispose-time write is still draining.
  let stopping = false;
  let tail: Promise<void> = Promise.resolve();
  let startedAt = Date.now();
  let changeTimes: HistoryChangeTime[] = [];
  /** Last VV we recorded observation times for (peer -> exclusive counter). */
  let seenVV = new Map<string, number>();
  /** Version bytes of the last write, to skip idle rewrites. */
  let writtenVersion: Uint8Array | null = null;
  let seeded = false;
  let lastSnapshotBytes = 0;
  /** Op-log version the file holds, once this writer has written a full
   *  snapshot; later writes append only what came after it. */
  let writtenOplog: VersionVector | null = null;
  /** Bytes appended since the last full snapshot. */
  let appendedBytes = 0;
  /** changeTimes entries already in the file. */
  let timesWritten = 0;
  let failures = 0;
  /** Everyone seen, by Loro peer — names survive their owner leaving. */
  const names = new Map<string, string>();
  let priorInfo: HistoryInfo | undefined;
  // The seeding peer never changes; finding it decodes the whole op log,
  // so once per session (and only for a joiner who needs it).
  let seed: string | null | undefined;
  const seedOnce = (): string | null => (seed === undefined ? (seed = seedPeer(session)) : seed);

  // `whole`: write one full file even if only changes are pending, so
  // the file on disk stands alone again (a build that reads only the
  // main file, like the original CardMirror on the same computer, then
  // sees the session as it ended).
  const writeInner = async (whole = false): Promise<void> => {
    if (disposed || !host) return;
    try {
      if (!seeded) {
        seeded = true;
        // Resuming a room this machine already has history for: merge,
        // so earlier observation times (and the true start) survive.
        const prior = await host.readHistory({ roomId: session.roomId });
        if (prior) {
          priorInfo = prior.info;
          startedAt = Math.min(startedAt, prior.startedAt);
          changeTimes = [...prior.changeTimes];
          for (const t of changeTimes) {
            seenVV.set(t.peer, Math.max(seenVV.get(t.peer) ?? 0, t.counter));
          }
        }
      }
      const version = session.encodedVersion();
      const compact = whole && appendedBytes > 0;
      if (writtenVersion && bytesEqual(writtenVersion, version) && !compact) return;
      // Note how far each peer had advanced by now — the version list's
      // only clock. VV counters are exclusive uppers ("knows ops < v").
      const now = Date.now();
      const vv = session.loroDoc.version().toJSON() as Map<string, number>;
      for (const [peer, counter] of vv) {
        if ((seenVV.get(peer) ?? 0) < counter) {
          seenVV.set(peer, counter);
          changeTimes.push({ peer, counter, at: now });
        }
      }
      const info = opts.describe ? sessionInfo(opts.describe(), names, seedOnce, priorInfo) : undefined;
      if (info) priorInfo = info;
      const docTitle = getDocTitle() || 'Untitled';
      // Only the changes since the last write: a full snapshot export is
      // a synchronous wasm call on this thread (0.3-0.8 s on a 20 MB
      // master), an update since a version is about a millisecond. A full
      // snapshot again once the appended changes reach half its size.
      const append =
        !whole &&
        writtenOplog !== null &&
        !!host.appendHistory &&
        appendedBytes < Math.max(APPEND_COMPACT_MIN_BYTES, lastSnapshotBytes / 2);
      const oplogNow = session.loroDoc.oplogVersion();
      if (append) {
        const update = session.loroDoc.export({ mode: 'update', from: writtenOplog! });
        await host.appendHistory!({
          v: 1,
          roomId: session.roomId,
          docTitle,
          updatedAt: now,
          changeTimes: changeTimes.slice(timesWritten),
          ...(info ? { info } : {}),
          update,
        });
        appendedBytes += update.byteLength;
      } else {
        const snapshot = session.exportSnapshot();
        const envelope: HistoryEnvelopeWrite = {
          v: 1,
          roomId: session.roomId,
          docTitle,
          startedAt,
          updatedAt: now,
          changeTimes,
          ...(info ? { info } : {}),
          snapshot,
        };
        await host.writeHistory(envelope);
        lastSnapshotBytes = snapshot.byteLength;
        appendedBytes = 0;
      }
      writtenOplog = oplogNow;
      timesWritten = changeTimes.length;
      writtenVersion = version;
      if (failures > 0) {
        failures = 0;
        opts.onFailure?.(0);
      }
    } catch {
      /* disk full/denied — history degrades, the session still works */
      // Next time, a whole snapshot: an append may have lost its file.
      writtenOplog = null;
      opts.onFailure?.(++failures);
    }
  };

  const write = (whole = false): Promise<void> => {
    tail = tail.then(() => writeInner(whole));
    return tail;
  };

  // Self-rescheduling timer so the cadence can slow for huge docs.
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = (delay: number): void => {
    timer = setTimeout(() => {
      void write().finally(() => {
        if (!disposed && !stopping) {
          // Appends cost next to nothing: the slow cadence is for hosts
          // that can only write whole snapshots.
          schedule(
            lastSnapshotBytes > BIG_SNAPSHOT_BYTES && !host?.appendHistory ? HISTORY_PERSIST_SLOW_MS : HISTORY_PERSIST_MS,
          );
        }
      });
    }, delay);
  };
  schedule(INITIAL_WRITE_DELAY_MS);
  // Closing the window (or quitting) is how most sessions end: leave one
  // whole file behind, like dispose does. The window is going away, so
  // the full export's pause is never felt.
  const onPageHide = (): void => void write(true);
  // Only the HIDE transition: visibilitychange also fires on tab-in, and
  // a write is a synchronous full snapshot export (0.3-0.8s on a 20 MB
  // master) — alt-tabbing BACK to a big co-edited doc froze the renderer
  // (2026-09-01 review). pagehide stays unconditional.
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') void write();
  };
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibility);

  const handle: HistoryHandle = {
    flush: () => write(),
    dispose: () => {
      // One last write so the file covers the session's final state,
      // then stop. The file itself is retained unconditionally — a
      // remote tombstone must not be able to destroy the evidence.
      stopping = true;
      void write(true).finally(() => {
        disposed = true;
      });
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      liveHandles.delete(session.roomId);
    },
  };
  // Never clobber a live writer for the same room: with two handles the
  // first became unreachable (historyHandleFor / dispose only ever saw
  // the last) while still writing. Keep the first; stop this one.
  const existing = liveHandles.get(session.roomId);
  if (existing) {
    console.warn('[collab-history] a history writer is already live for this room — keeping it');
    if (timer !== null) clearTimeout(timer);
    disposed = true;
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onVisibility);
    return existing;
  }
  liveHandles.set(session.roomId, handle);
  return handle;
}

/** What the writer is told about the session at each write. */
export interface SessionDescription {
  role: 'host' | 'participant' | 'spectator';
  selfName: string;
  /** The starter's name as the host published it in the room's meta. */
  startedBy?: string | null;
  present: { peer: string; name: string }[];
  fileName?: string | null;
  filePath?: string | null;
}

/** The peer that seeded the room: its first change has the lowest
 *  lamport (the host seeds before anyone joins). */
export function seedPeer(session: Pick<CollabSession, 'loroDoc'>): string | null {
  let best: { peer: string; lamport: number } | null = null;
  try {
    for (const [peer, changes] of session.loroDoc.getAllChanges()) {
      const first = changes[0];
      if (first && (!best || first.lamport < best.lamport)) best = { peer, lamport: first.lamport };
    }
  } catch {
    return null;
  }
  return best?.peer ?? null;
}

/** Fold one write's view of the session into the stored info: names
 *  accumulate (this run's and the file's earlier ones), the starter is
 *  kept once known. Exported for tests. */
export function sessionInfo(
  d: SessionDescription,
  names: Map<string, string>,
  seed: () => string | null,
  prior?: HistoryInfo,
): HistoryInfo {
  for (const p of d.present) if (p.name.trim()) names.set(p.peer, p.name.trim());
  const people: string[] = [];
  const add = (n: string | undefined): void => {
    const t = n?.trim();
    if (t && !people.includes(t)) people.push(t);
  };
  for (const n of prior?.people ?? []) add(n);
  add(d.selfName);
  for (const n of names.values()) add(n);
  let startedBy = prior?.startedBy;
  if (d.role === 'host') startedBy = d.selfName.trim() || startedBy;
  else if (d.startedBy?.trim()) startedBy = d.startedBy.trim();
  else if (!startedBy) {
    const peer = seed();
    startedBy = peer ? names.get(peer) : undefined;
  }
  const out: HistoryInfo = { role: d.role, people: people.slice(0, 60) };
  if (startedBy) out.startedBy = startedBy;
  const fileName = d.fileName?.trim() || prior?.fileName;
  if (fileName) out.fileName = fileName;
  const filePath = d.filePath || prior?.filePath;
  if (filePath) out.filePath = filePath;
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ── Version-list derivation (pure; unit-tested) ─────────────────────

export interface VersionRow {
  /** Checkout target: the causal heads once this change is included. */
  frontier: { peer: `${number}`; counter: number }[];
  peer: string;
  /** Local observation time, or null for changes that predate this
   *  machine's tracking (an imported room, a pre-feature session). */
  atMs: number | null;
  /** True on the row that stands in for the session's initial seeding
   *  (see collapseSeedPrefix). */
  isSeed?: boolean;
}

export interface VersionGroup {
  rows: VersionRow[];
  /** First/last known times in the group (null for untimed groups). */
  startMs: number | null;
  endMs: number | null;
  peers: string[];
}

/** Every change in causal order, each with the frontier that checkout
 *  needs to reproduce the document as of that change. */
export function deriveVersionRows(
  ldoc: LoroDoc,
  changeTimes: readonly HistoryChangeTime[],
): VersionRow[] {
  type Ch = {
    peer: `${number}`;
    counter: number;
    length: number;
    lamport: number;
    deps: { peer: `${number}`; counter: number }[];
  };
  const all: Ch[] = [];
  for (const [peer, changes] of ldoc.getAllChanges()) {
    for (const c of changes) {
      all.push({ peer, counter: c.counter, length: c.length, lamport: c.lamport, deps: c.deps });
    }
  }
  // A linear extension of causality: a change's lamport is strictly
  // greater than each dep's (start = max over dep END lamports), so
  // sorting by lamport can never place a child before its dependency;
  // lamport ties are concurrent and safe in either order.
  all.sort((a, b) => a.lamport - b.lamport || (a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : a.counter - b.counter));

  // Sort observation times once; a change's time is the FIRST tick that
  // covered its last op (counter+length <= observed exclusive counter).
  const timesByPeer = new Map<string, HistoryChangeTime[]>();
  for (const t of changeTimes) {
    const arr = timesByPeer.get(t.peer) ?? [];
    arr.push(t);
    timesByPeer.set(t.peer, arr);
  }
  for (const arr of timesByPeer.values()) arr.sort((a, b) => a.counter - b.counter);
  const timeFor = (peer: string, endExclusive: number): number | null => {
    const arr = timesByPeer.get(peer);
    if (!arr) return null;
    for (const t of arr) if (t.counter >= endExclusive) return t.at;
    return null;
  };

  const heads = new Set<string>();
  const key = (p: string, c: number): string => `${p}:${c}`;
  const rows: VersionRow[] = [];
  for (const c of all) {
    for (const d of c.deps) heads.delete(key(d.peer, d.counter));
    heads.add(key(c.peer, c.counter + c.length - 1));
    // Collapse to one head per peer (a peer's ops are totally ordered,
    // so its max counter covers the rest) — insurance against a dep
    // list that omits a same-peer predecessor.
    const perPeer = new Map<string, number>();
    for (const h of heads) {
      const at = h.lastIndexOf(':');
      const p = h.slice(0, at);
      const n = Number(h.slice(at + 1));
      perPeer.set(p, Math.max(perPeer.get(p) ?? -1, n));
    }
    rows.push({
      frontier: [...perPeer].map(([p, n]) => ({ peer: p as `${number}`, counter: n })),
      peer: c.peer,
      atMs: timeFor(c.peer, c.counter + c.length),
    });
  }
  return rows;
}

/**
 * Collapse the seeding prefix to one row. Hosting a session writes the
 * ENTIRE document into the CRDT as one commit, which Loro splits into
 * several changes (~6 for a 60-card file) — so the list otherwise opens
 * with a run of "versions" that are just the document half-built,
 * top-down, reading as if the bottom cards were deleted. Those cuts are
 * noise: nobody wants a partially seeded document. The leading run of
 * same-peer rows sharing one observation tick (or untimed) collapses to
 * its LAST row, marked `isSeed` so the dialog can label it "Session
 * started". Host edits inside the first ~20s write window fold in too —
 * an acceptable loss of granularity for the opening seconds.
 */
export function collapseSeedPrefix(rows: readonly VersionRow[]): VersionRow[] {
  if (rows.length < 2) {
    return rows.map((r, i) => (i === rows.length - 1 ? { ...r, isSeed: true } : r));
  }
  const first = rows[0]!;
  let end = 0; // inclusive end of the seed run
  while (
    end + 1 < rows.length &&
    rows[end + 1]!.peer === first.peer &&
    rows[end + 1]!.atMs === first.atMs
  ) {
    end++;
  }
  return [{ ...rows[end]!, isSeed: true }, ...rows.slice(end + 1)];
}

/** Group rows by idle gap. Untimed rows extend the current group (or
 *  form a leading one), so pre-tracking history stays reachable. */
export function groupVersionRows(
  rows: readonly VersionRow[],
  gapMs: number = HISTORY_GROUP_GAP_MS,
): VersionGroup[] {
  const groups: VersionGroup[] = [];
  let cur: VersionGroup | null = null;
  let lastTimed: number | null = null;
  for (const row of rows) {
    const fresh =
      cur === null || (row.atMs !== null && lastTimed !== null && row.atMs - lastTimed > gapMs);
    if (fresh) {
      cur = { rows: [], startMs: row.atMs, endMs: row.atMs, peers: [] };
      groups.push(cur);
    }
    cur!.rows.push(row);
    if (row.atMs !== null) {
      if (cur!.startMs === null) cur!.startMs = row.atMs;
      cur!.endMs = row.atMs;
      lastTimed = row.atMs;
    }
    if (!cur!.peers.includes(row.peer)) cur!.peers.push(row.peer);
  }
  return groups;
}

// ── Reconstruction ──────────────────────────────────────────────────

/** Materialize the document as of `frontier`, from a history file's
 *  snapshot. Always a scratch doc — the live session never checks out.
 *
 *  Deliberately does NOT use `checkout()`: Loro's checkout can spin
 *  unboundedly on large concurrent movable-list histories (observed
 *  live 2026-08-13 — 100% CPU, no return, on a real session's history;
 *  the same rows rebuild in seconds this way). Instead the update log
 *  is cut at the row's version (a frontier's causal closure) and
 *  imported into a fresh doc — the identical document state, and the
 *  scratch doc stays ATTACHED, so the binding reader's
 *  getOrCreateContainer writes (a cut landing mid-node leaves a map
 *  missing its children/attributes container) are ordinary edits
 *  rather than readonly-checkout violations. */
/** A reusable materializer over ONE imported source doc: the recover
 *  dialog materializes per preview click and again on "Open copy", and
 *  each call re-imported the whole snapshot (plus, on Open copy,
 *  re-decoded its base64) (2026-09-01 review, PH-A7). The per-version
 *  checkout itself is unchanged — and still never checkout()s. */
export function createVersionMaterializer(
  snapshot: Uint8Array,
): (frontier: VersionRow['frontier']) => PMNode {
  const source = new LoroDoc();
  source.import(snapshot);
  return (frontier) => materializeFrom(source, frontier);
}

/** The document as a session's history ends: its latest state. */
export function latestVersion(snapshot: Uint8Array): PMNode {
  const ldoc = new LoroDoc();
  configTextStyle(ldoc);
  ldoc.import(snapshot);
  return createNodeFromLoroObj(schema, ldoc.getMap('doc') as never, new Map()) as PMNode;
}

export function materializeVersion(
  snapshot: Uint8Array,
  frontier: VersionRow['frontier'],
): PMNode {
  const source = new LoroDoc();
  source.import(snapshot);
  return materializeFrom(source, frontier);
}

function materializeFrom(source: LoroDoc, frontier: VersionRow['frontier']): PMNode {
  const vv = source.frontiersToVV(frontier);
  const prefix = source.exportJsonUpdates(undefined, vv);
  const ldoc = new LoroDoc();
  configTextStyle(ldoc);
  ldoc.importJsonUpdates(prefix);
  return createNodeFromLoroObj(schema, ldoc.getMap('doc') as never, new Map()) as PMNode;
}

/** The envelope's full Loro snapshot, with any changes appended after it
 *  merged in (a one-off cost when a history is opened). */
export function snapshotFromEnvelope(envelope: HistoryEnvelope): Uint8Array {
  const base = base64ToBytes(envelope.snapshotB64);
  if (!envelope.updatesB64?.length) return base;
  const ldoc = new LoroDoc();
  configTextStyle(ldoc);
  ldoc.importBatch([base, ...envelope.updatesB64.map(base64ToBytes)]);
  return ldoc.export({ mode: 'snapshot' });
}
