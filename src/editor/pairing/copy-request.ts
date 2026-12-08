/**
 * Ask for a copy (Join session → Past sessions): a teammate who wasn't in
 * an ended session asks someone who was for the document as it ended.
 *
 * Two mailbox items, both ordinary sealed pairing messages:
 *  - `copy-request`: "please send me this session". Its slice is a line
 *    of text saying so (what a build without this feature shows: the
 *    original CardMirror, whose versions will pass the floor below), and
 *    the request itself rides beside the slice as `copyRequest` {roomId,
 *    title, endedAt}. This build keeps it out of every card list and
 *    count; the receiver is asked about it in a dialog
 *    (collab/session-copy.ts) and the request goes once answered.
 *  - `session-copy`: the reply, an ordinary card item whose slice is the
 *    whole document. Everything that handles cards handles it (preview,
 *    insert, drag), and the Receive pill adds Open, which opens it as a
 *    new unsaved document.
 *
 * Both carry SESSION_COPY_MIN_VERSION as the envelope floor, so an older
 * build gets the "update to receive this" path. The floor compares
 * versions only, not which build, hence the readable text above. Zero
 * collab/Loro imports: the inbox store uses this.
 */

import { Fragment, Slice } from 'prosemirror-model';
import { schema } from '../../schema/index.js';
import type { SendItem } from './relay-client.js';
import type { InboxItem } from './inbox-store.js';
import type { PairingPartner } from '../settings.js';
import { looksLikePairingCode, normalizePairingCode } from './pairing-ids.js';

export const COPY_REQUEST_ITEM_TYPE = 'copy-request';
export const SESSION_COPY_ITEM_TYPE = 'session-copy';
/** First release that understands both items. */
export const SESSION_COPY_MIN_VERSION = '1.19.1';

export interface CopyRequestPayload {
  roomId: string;
  /** The session's name, as the team listing gave it. */
  title: string;
  /** When it ended (epoch ms; 0 = not known). */
  endedAt: number;
}

export function buildCopyRequestItem(p: CopyRequestPayload, from: string): SendItem {
  const who = from.trim() || 'A teammate';
  const text =
    `${who} asks for a copy of \u201c${p.title || 'a co-editing session'}\u201d, a co-editing session ` +
    `you started or were in. To send it, open Join session \u2192 Past sessions \u2192 Open a copy, ` +
    `save it, and send them the file.`;
  const para = schema.nodes['paragraph']!.create(null, schema.text(text));
  return {
    label: `Copy of \u201c${p.title || 'a session'}\u201d?`,
    type: COPY_REQUEST_ITEM_TYPE,
    sliceJson: {
      ...new Slice(Fragment.from(para), 0, 0).toJSON(),
      copyRequest: { roomId: p.roomId, title: p.title, endedAt: p.endedAt },
    },
  };
}

/** A copy request's payload, or null when the item isn't a well-formed one. */
export function parseCopyRequest(item: Pick<InboxItem, 'type' | 'sliceJson'>): CopyRequestPayload | null {
  if (item.type !== COPY_REQUEST_ITEM_TYPE) return null;
  const outer = item.sliceJson as Record<string, unknown> | null;
  const p = outer && typeof outer === 'object' ? (outer['copyRequest'] as Record<string, unknown> | null) : null;
  if (!p || typeof p !== 'object') return null;
  const roomId = p['roomId'];
  if (typeof roomId !== 'string' || !/^[A-Za-z0-9_-]{4,128}$/.test(roomId)) return null;
  const title = typeof p['title'] === 'string' ? p['title'].slice(0, 200) : '';
  const endedAt = typeof p['endedAt'] === 'number' && Number.isFinite(p['endedAt']) ? p['endedAt'] : 0;
  return { roomId, title, endedAt };
}

/** Requests are not cards: kept out of the inbox lists and counts. */
export function isCopyRequest(item: Pick<InboxItem, 'type'>): boolean {
  return item.type === COPY_REQUEST_ITEM_TYPE;
}

export interface CopySource {
  code: string;
  /** Your nickname for them, or the name the listing gave. */
  name: string;
  /** Started the session (else: was in it). */
  starter: boolean;
}

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whom to ask for a copy of a past session: whoever started it (by the
 *  send code its listing carries, else a contact with that name), else
 *  contacts named among the people in it. Never yourself. Pure. */
export function copySources(
  row: { startedBy: string; startedByCode?: string; people: readonly string[] },
  partners: readonly PairingPartner[],
  me: { code: string; name: string },
): CopySource[] {
  const out: CopySource[] = [];
  const mine = normalizePairingCode(me.code);
  const add = (code: string, name: string, starter: boolean): void => {
    const c = normalizePairingCode(code);
    if (!looksLikePairingCode(c) || c === mine || out.some((s) => s.code === c)) return;
    out.push({ code: c, name, starter });
  };
  const nickname = (code: string): string | undefined =>
    partners.find((p) => normalizePairingCode(p.code) === normalizePairingCode(code))?.name;
  if (row.startedByCode) add(row.startedByCode, nickname(row.startedByCode) ?? row.startedBy, true);
  if (!out.length && row.startedBy && !sameName(row.startedBy, me.name)) {
    for (const p of partners) if (sameName(p.name, row.startedBy)) add(p.code, p.name, true);
  }
  if (out.length) return out;
  for (const person of row.people) {
    if (sameName(person, me.name)) continue;
    for (const p of partners) if (sameName(p.name, person)) add(p.code, p.name, false);
  }
  return out;
}
