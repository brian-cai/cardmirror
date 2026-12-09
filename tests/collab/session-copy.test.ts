// @vitest-environment jsdom
/**
 * Ask for a copy of a past session (pairing/copy-request.ts,
 * collab/session-copy.ts): the request item, whom it goes to, the inbox
 * keeping it out of the card lists, and the answer — the document as the
 * session ended, read from this computer's history and mailed back as a
 * card item that opens as a document.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import {
  buildCopyRequestItem,
  buildCopyUnavailableItem,
  copyMayBeGone,
  copySources,
  parseCopyRequest,
  parseCopyUnavailable,
  COPY_UNAVAILABLE_ITEM_TYPE,
  SESSION_COPY_ITEM_TYPE,
  SESSION_COPY_MIN_VERSION,
} from '../../src/editor/pairing/copy-request.js';
import { inboxStore, type InboxItem } from '../../src/editor/pairing/inbox-store.js';
import { settings } from '../../src/editor/settings.js';
import { checkedSliceFromJSON } from '../../src/schema/slice-check.js';
import { createLoroPeers, settle, findText, type LoroPeer } from './_loro-helpers.js';

const sent: { codes: string[]; item: { label: string; type: string; sliceJson: unknown }; opts: unknown }[] = [];
let history: { docTitle: string; snapshotB64: string } | null = null;
let confirmAnswer = true;

vi.mock('../../src/editor/pairing/relay-client.js', () => ({
  relayClient: {
    send: async (codes: string[], item: { label: string; type: string; sliceJson: unknown }, opts: unknown) => {
      sent.push({ codes, item, opts });
      return { ok: codes.length, fail: 0, authFail: 0 };
    },
  },
}));
vi.mock('../../src/editor/host/index.js', async (orig) => ({
  ...(await orig<object>()),
  getElectronHost: () => ({ readHistory: async () => history }),
}));
const toasts: string[] = [];
vi.mock('../../src/editor/toast.js', () => ({
  showToast: (m: string) => void toasts.push(m),
}));
vi.mock('../../src/editor/confirm-dialog.js', () => ({
  showConfirm: async () => confirmAnswer,
}));

const ME = 'cmk1.me';
const SAM = 'cmk1.sam';
const ANA = 'cmk1.ana';

function seedInbox(items: InboxItem[]): void {
  const store = inboxStore as unknown as { items: InboxItem[]; fire: () => void };
  store.items = items;
  store.fire();
}

function request(id: string, roomId: string, over: Partial<InboxItem> = {}): InboxItem {
  const it = buildCopyRequestItem({ roomId, title: 'Round 3 Neg', endedAt: Date.now() - 86_400_000 }, 'Ana');
  return {
    id,
    label: it.label,
    type: it.type,
    sliceJson: it.sliceJson,
    senderName: 'Ana',
    senderCode: ANA,
    receivedAt: Date.now(),
    read: false,
    ...over,
  };
}

beforeEach(() => {
  sent.length = 0;
  toasts.length = 0;
  history = null;
  confirmAnswer = true;
  localStorage.clear();
  settings.set('pairingOwnCode', ME);
  settings.set('pairingEnabled', true);
  settings.set('pairingDisplayName', 'Brian');
  settings.set('pairingPartners', [
    { code: SAM, name: 'Sam' },
    { code: ANA, name: 'Ana' },
  ]);
});

afterEach(async () => {
  seedInbox([]);
  (await import('../../src/editor/collab/session-copy.js')).__resetSessionCopyForTests();
});

describe('the copy request item', () => {
  it('round-trips, and rejects anything that is not one', () => {
    const it = buildCopyRequestItem({ roomId: 'a1b2c3d4e5f60718', title: 'R3', endedAt: 5 }, 'Ana');
    expect(parseCopyRequest(it)).toEqual({ roomId: 'a1b2c3d4e5f60718', title: 'R3', endedAt: 5 });
    // A build without the feature (the original CardMirror passes the
    // version floor too) shows it as a readable line of text.
    const slice = checkedSliceFromJSON(it.sliceJson);
    expect(slice.content.textBetween(0, slice.content.size)).toContain('Ana asks for a copy of \u201cR3\u201d');
    expect(parseCopyRequest({ type: 'card', sliceJson: it.sliceJson })).toBeNull();
    expect(parseCopyRequest({ type: it.type, sliceJson: { copyRequest: { roomId: '../etc' } } })).toBeNull();
    expect(parseCopyRequest({ type: it.type, sliceJson: null })).toBeNull();
  });
});

describe('the "no copy" answer', () => {
  it('round-trips and reads as a line of text in a build without the feature', () => {
    const it = buildCopyUnavailableItem({ roomId: 'a1b2c3d4e5f60718', title: 'R3' }, 'Sam');
    expect(parseCopyUnavailable(it)).toEqual({ roomId: 'a1b2c3d4e5f60718', title: 'R3' });
    const slice = checkedSliceFromJSON(it.sliceJson);
    expect(slice.content.textBetween(0, slice.content.size)).toContain('Sam doesn\u2019t have a copy of \u201cR3\u201d');
    expect(parseCopyUnavailable({ type: 'card', sliceJson: it.sliceJson })).toBeNull();
    expect(parseCopyUnavailable({ type: it.type, sliceJson: { copyUnavailable: { roomId: '../x' } } })).toBeNull();
  });
});

describe('may be gone', () => {
  const DAY = 86_400_000;
  const now = 1000 * DAY;
  it('past what the person asked keeps: 30 days unless the starter lists longer', () => {
    expect(copyMayBeGone({ endedAt: now - 10 * DAY }, true, now)).toBe(false);
    expect(copyMayBeGone({ endedAt: now - 31 * DAY }, true, now)).toBe(true);
    expect(copyMayBeGone({ endedAt: now - 31 * DAY, keepDays: 180 }, true, now)).toBe(false);
    expect(copyMayBeGone({ endedAt: now - 181 * DAY, keepDays: 180 }, true, now)).toBe(true);
    // Asking someone else: their setting isn't known.
    expect(copyMayBeGone({ endedAt: now - 31 * DAY, keepDays: 180 }, false, now)).toBe(true);
    expect(copyMayBeGone({ endedAt: 0 }, true, now)).toBe(false);
  });

  it('the listing carries keepDays and drops nonsense', async () => {
    const { buildListingPayload, parseListingPayload } = await import('../../src/editor/collab/team-sessions.js');
    const base = { name: 'R3', startedBy: 'Sam', mode: 'request' as const, shareCode: '' };
    expect(parseListingPayload(buildListingPayload({ ...base, keepDays: 180 }))?.keepDays).toBe(180);
    expect(buildListingPayload({ ...base, keepDays: -1 }).keepDays).toBeUndefined();
    expect(parseListingPayload({ ...buildListingPayload(base), keepDays: '180' })?.keepDays).toBeUndefined();
  });
});

describe('the listing carries the starter’s send code', () => {
  it('round-trips a real code and drops anything else', async () => {
    const { buildListingPayload, parseListingPayload } = await import('../../src/editor/collab/team-sessions.js');
    const base = { name: 'R3', startedBy: 'Sam', mode: 'request' as const, shareCode: '' };
    expect(parseListingPayload(buildListingPayload({ ...base, startedByCode: SAM }))?.startedByCode).toBe(SAM);
    expect(buildListingPayload({ ...base, startedByCode: 'junk' }).startedByCode).toBeUndefined();
    expect(parseListingPayload({ ...buildListingPayload(base), startedByCode: 'junk' })?.startedByCode).toBeUndefined();
  });
});

describe('whom to ask', () => {
  const partners = [
    { code: SAM, name: 'Sam' },
    { code: ANA, name: 'Ana' },
  ];
  const me = { code: ME, name: 'Brian' };

  it('the starter by the code the listing carries, with your nickname for them', () => {
    expect(copySources({ startedBy: 'Samuel', startedByCode: SAM, people: ['Ana'] }, partners, me)).toEqual([
      { code: SAM, name: 'Sam', starter: true },
    ]);
  });

  it('else a contact with the starter’s name, else contacts who were in it; never yourself', () => {
    expect(copySources({ startedBy: 'sam', people: [] }, partners, me)).toEqual([{ code: SAM, name: 'Sam', starter: true }]);
    expect(copySources({ startedBy: 'Jo', people: ['Ana', 'Brian', 'Sam'] }, partners, me)).toEqual([
      { code: ANA, name: 'Ana', starter: false },
      { code: SAM, name: 'Sam', starter: false },
    ]);
    expect(copySources({ startedBy: 'Brian', startedByCode: ME, people: [] }, partners, me)).toEqual([]);
    expect(copySources({ startedBy: 'Jo', people: ['Kim'] }, partners, me)).toEqual([]);
  });
});

describe('the inbox', () => {
  it('keeps requests out of the lists and counts, and hands them to the handler', () => {
    const card: InboxItem = { ...request('c1', 'r'), type: 'card', sliceJson: {} };
    seedInbox([card, request('q1', 'a1b2c3d4e5f60718')]);
    expect(inboxStore.list().map((i) => i.id)).toEqual(['c1']);
    expect(inboxStore.unreadCount()).toBe(1);
    expect(inboxStore.archivedList()).toEqual([]);
    expect(inboxStore.copyRequests().map((i) => i.id)).toEqual(['q1']);
  });
});

describe('asking', () => {
  it('mails the starter a request, floored to the release that understands it', async () => {
    const { askForCopy, copyAlreadyAsked } = await import('../../src/editor/collab/session-copy.js');
    const res = await askForCopy({ roomId: 'a1b2c3d4e5f60718', name: 'Round 3 Neg', startedBy: 'Sam', people: ['Ana'], endedAt: 9 });
    expect(res.ok).toBe(true);
    expect(res.message).toContain('Asked Sam');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.codes).toEqual([SAM]);
    expect(parseCopyRequest(sent[0]!.item)).toEqual({ roomId: 'a1b2c3d4e5f60718', title: 'Round 3 Neg', endedAt: 9 });
    expect(sent[0]!.opts).toMatchObject({ minReceiverVersion: SESSION_COPY_MIN_VERSION });
    expect(copyAlreadyAsked('a1b2c3d4e5f60718')).toBe(true);
  });

  it('says to add a contact when nobody can be reached', async () => {
    const { askForCopy } = await import('../../src/editor/collab/session-copy.js');
    const res = await askForCopy({ roomId: 'a1b2c3d4e5f60718', name: 'X', startedBy: 'Jo', people: [], endedAt: 0 });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('Add Jo to your contacts');
    expect(sent).toHaveLength(0);
  });
});

describe('answering', () => {
  function card(i: number): PMNode {
    return schema.nodes['card']!.createChecked(null, [
      schema.nodes['tag']!.create({ id: newHeadingId() }, schema.text(`Tag ${i}`)),
      schema.nodes['card_body']!.create(null, schema.text(`ANCHOR${i} body text ${i}`)),
    ]);
  }

  async function sessionHistory(): Promise<{ expected: PMNode; snapshotB64: string }> {
    const peers = await createLoroPeers(schema.nodes['doc']!.createChecked(null, [card(0), card(1)]), 1);
    const a = peers[0] as LoroPeer;
    const r = findText(a.view.state.doc, 'ANCHOR1');
    a.view.dispatch(a.view.state.tr.insert(r.to, schema.text('-EDITED')));
    await settle();
    const bytes = a.exportAll();
    return { expected: a.view.state.doc, snapshotB64: Buffer.from(bytes).toString('base64') };
  }

  async function runHandler(): Promise<void> {
    const { installCopyRequestHandler } = await import('../../src/editor/collab/session-copy.js');
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    installCopyRequestHandler();
    window.dispatchEvent(new Event('focus'));
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  }

  it('Send a copy mails the document as the session ended, and the request goes', async () => {
    const h = await sessionHistory();
    history = { docTitle: 'Round 3 Neg', snapshotB64: h.snapshotB64 };
    seedInbox([request('q1', 'a1b2c3d4e5f60718')]);
    await runHandler();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.codes).toEqual([ANA]);
    expect(sent[0]!.item.type).toBe(SESSION_COPY_ITEM_TYPE);
    expect(sent[0]!.item.label).toBe('Round 3 Neg');
    expect(sent[0]!.opts).toMatchObject({ minReceiverVersion: SESSION_COPY_MIN_VERSION, subject: 'Copy of “Round 3 Neg”' });
    const { checkedSliceFromJSON } = await import('../../src/schema/slice-check.js');
    const doc = schema.topNodeType.createAndFill(null, checkedSliceFromJSON(sent[0]!.item.sliceJson).content)!;
    expect(doc.textContent).toBe(h.expected.textContent);
    expect(doc.textContent).toContain('-EDITED');
    expect(inboxStore.copyRequests()).toEqual([]);
  });

  it('Not now keeps the request and sends nothing', async () => {
    history = { docTitle: 'Round 3 Neg', snapshotB64: (await sessionHistory()).snapshotB64 };
    confirmAnswer = false;
    seedInbox([request('q1', 'a1b2c3d4e5f60718')]);
    await runHandler();
    expect(sent).toHaveLength(0);
    expect(inboxStore.copyRequests().map((i) => i.id)).toEqual(['q1']);
  });

  it('a session this computer has no history of: the asker is told, and the request goes', async () => {
    seedInbox([request('q1', 'a1b2c3d4e5f60718')]);
    await runHandler();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.codes).toEqual([ANA]);
    expect(sent[0]!.item.type).toBe(COPY_UNAVAILABLE_ITEM_TYPE);
    expect(parseCopyUnavailable(sent[0]!.item)).toEqual({ roomId: 'a1b2c3d4e5f60718', title: 'Round 3 Neg' });
    expect(sent[0]!.opts).toMatchObject({ minReceiverVersion: SESSION_COPY_MIN_VERSION });
    expect(inboxStore.copyRequests()).toEqual([]);
    expect(toasts.join(' ')).toContain('they\u2019ve been told');
  });

  it('the asker hears "no copy" once, and the Ask button then says so', async () => {
    const { askForCopy, copyUnavailableFrom } = await import('../../src/editor/collab/session-copy.js');
    await askForCopy({ roomId: 'a1b2c3d4e5f60718', name: 'Round 3 Neg', startedBy: 'Sam', people: [], endedAt: 9 });
    expect(copyUnavailableFrom('a1b2c3d4e5f60718')).toBeNull();
    sent.length = 0;
    const it = buildCopyUnavailableItem({ roomId: 'a1b2c3d4e5f60718', title: 'Round 3 Neg' }, 'Sam');
    seedInbox([
      { id: 'n1', label: it.label, type: it.type, sliceJson: it.sliceJson, senderName: 'Sam', senderCode: SAM, receivedAt: Date.now(), read: false },
    ]);
    // Not a card: no list, no count.
    expect(inboxStore.list()).toEqual([]);
    expect(inboxStore.unreadCount()).toBe(0);
    await runHandler();
    window.dispatchEvent(new Event('focus'));
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
    expect(toasts.filter((t) => t.includes('any more'))).toEqual(['Sam doesn\u2019t have \u201cRound 3 Neg\u201d any more.']);
    expect(copyUnavailableFrom('a1b2c3d4e5f60718')).toEqual(['Sam']);
    expect(inboxStore.copyUnavailableReplies()).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('Not now holds a request back from every window for a while; old ones expire', async () => {
    const { nextCopyRequest, NOT_NOW_MS, REQUEST_MAX_AGE_MS } = await import('../../src/editor/collab/session-copy.js');
    const now = 10 * REQUEST_MAX_AGE_MS;
    const a = request('a', 'a1b2c3d4e5f60718', { receivedAt: now - 1000 });
    const b = request('b', 'b1b2c3d4e5f60718', { receivedAt: now - 1000 });
    expect(nextCopyRequest([a, b], { a: now + NOT_NOW_MS }, now)?.id).toBe('b');
    expect(nextCopyRequest([a, b], { a: now - 1 }, now)?.id).toBe('a');
    expect(nextCopyRequest([{ ...a, receivedAt: now - REQUEST_MAX_AGE_MS - 1 }], {}, now)).toBeNull();
  });
});
