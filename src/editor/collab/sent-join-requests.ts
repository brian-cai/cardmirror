/**
 * The join requests this computer sent, and what became of them.
 *
 * A team-session request is answered on the relay by deleting it: approve
 * sends the invite first and then deletes, deny only deletes. So a request
 * that's gone with no invite in the Inbox was turned down. Reading it that
 * way needs nothing from the approver's version and no new message.
 *
 * Kept in localStorage, so a restart still knows what was asked (the button
 * doesn't offer to ask twice) and can still take a request back. Light
 * module (no Loro).
 */

import { dropsFeatureForRoom, type TeamContext } from './team-sessions.js';

const KEY = 'pmd-sent-join-requests';
/** Relays drop a request after a day (team-sessions-v1 requestTtlSeconds). */
export const SENT_REQUEST_TTL_MS = 86_400_000;
/** How long a request must have been gone, with no invite, before it reads
 *  as denied: the invite travels by a different route and may land later. */
export const DENIED_GRACE_MS = 45_000;

interface SentRequest {
  requestId: string;
  name: string;
  at: number;
  /** When a check first found it gone. */
  goneAt?: number;
  denied?: boolean;
}

export type SentRequestState = 'none' | 'sent' | 'denied';

function read(now = Date.now()): Record<string, SentRequest> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, SentRequest> = {};
    for (const [id, r] of Object.entries(raw as Record<string, SentRequest>)) {
      if (typeof r?.requestId === 'string' && now - r.at < SENT_REQUEST_TTL_MS) out[id] = r;
    }
    return out;
  } catch {
    return {};
  }
}

function write(map: Record<string, SentRequest>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(map));
  } catch {
    /* private mode / quota: this request just isn't remembered */
  }
}

export function rememberSentRequest(roomId: string, requestId: string, name: string, now = Date.now()): void {
  write({ ...read(now), [roomId]: { requestId, name, at: now } });
}

/** The request was answered with an invite, taken back, or joined anyway. */
export function forgetSentRequest(roomId: string): void {
  const map = read();
  if (!(roomId in map)) return;
  delete map[roomId];
  write(map);
}

export function sentRequestState(roomId: string): SentRequestState {
  const r = read()[roomId];
  return !r ? 'none' : r.denied ? 'denied' : 'sent';
}

/** Look at every unanswered request once. `invitedSince(roomId, at)`: is
 *  there an invite to that room, received since we asked? Resolves the
 *  sessions newly found to have turned us down. Never throws. */
export async function checkSentRequests(
  ctx: TeamContext,
  invitedSince: (roomId: string, at: number) => boolean,
  now: () => number = Date.now,
): Promise<Array<{ roomId: string; name: string }>> {
  const denied: Array<{ roomId: string; name: string }> = [];
  await Promise.all(
    Object.entries(read(now())).map(async ([roomId, r]) => {
      if (invitedSince(roomId, r.at)) {
        forgetSentRequest(roomId);
        return;
      }
      if (r.denied || !r.requestId) return;
      let waiting: boolean;
      try {
        waiting = (await ctx.client.listJoinRequests(roomId)).some((q) => q.requestId === r.requestId);
      } catch (err) {
        // The session ended or was unlisted. Offline and the like: next time.
        if (dropsFeatureForRoom(err)) forgetSentRequest(roomId);
        return;
      }
      // Cancelled, answered or asked again while the relay was replying.
      const map = read(now());
      const cur = map[roomId];
      if (!cur || cur.requestId !== r.requestId || cur.denied) return;
      if (waiting) {
        if (cur.goneAt === undefined) return;
        delete cur.goneAt;
      } else if (cur.goneAt === undefined) {
        cur.goneAt = now();
      } else if (now() - cur.goneAt >= DENIED_GRACE_MS && !invitedSince(roomId, r.at)) {
        cur.denied = true;
        denied.push({ roomId, name: cur.name });
      } else return;
      write(map);
    }),
  );
  return denied;
}

/** Take a request back. False when the relay couldn't be reached (the
 *  request still stands). */
export async function cancelSentRequest(ctx: TeamContext, roomId: string): Promise<boolean> {
  const r = read()[roomId];
  if (!r) return true;
  try {
    await ctx.client.deleteJoinRequest(roomId, r.requestId);
  } catch (err) {
    if (!dropsFeatureForRoom(err)) return false;
  }
  forgetSentRequest(roomId);
  return true;
}

export function __resetSentJoinRequestsForTests(): void {
  localStorage.removeItem(KEY);
}
