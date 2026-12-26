// @vitest-environment jsdom
/**
 * Join session's picker: saved copies and left rooms merged by room, live
 * rooms hidden, and the dialog's rejoin / forget / paste / cancel outcomes.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, afterEach } from 'vitest';
import {
  buildRejoinCandidates,
  groupPastByStarter,
  mergePastSessions,
  pickSessionToJoin,
  starterKey,
  STARTER_ME,
  whoIsIn,
  activeFirst,
  type PastSession,
  type PastTeamRow,
  type RejoinCandidate,
  type TeamSessionsSource,
} from '../../src/editor/collab/rejoin-picker.js';
import { settings } from '../../src/editor/settings.js';
import {
  saveRecentRoom,
  loadRecentRoom,
  type PersistedSessionRecord,
  type RecentRoomRecord,
} from '../../src/editor/collab/collab-store.js';

const rec = (roomId: string, updatedAt: number, over: Partial<PersistedSessionRecord> = {}) =>
  ({
    roomId,
    shareCode: `code-${roomId}`,
    role: 'participant',
    docTitle: `Saved ${roomId}`,
    updatedAt,
    guestPass: null,
    ...over,
  }) as PersistedSessionRecord;
const recent = (roomId: string, lastActiveAt: number, over: Partial<RecentRoomRecord> = {}): RecentRoomRecord => ({
  roomId,
  shareCode: `code-${roomId}`,
  role: 'participant',
  docTitle: `Left ${roomId}`,
  lastActiveAt,
  ...over,
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('buildRejoinCandidates', () => {
  it('merges by room: a saved copy wins over its recent entry, newest first', () => {
    const out = buildRejoinCandidates(
      [rec('a', 100)],
      [recent('a', 500, { guestPass: 'gp', leftAt: 500 }), recent('b', 300, { leftAt: 300 })],
      () => false,
    );
    expect(out.map((c) => [c.roomId, c.kind])).toEqual([
      ['b', 'left'],
      ['a', 'saved'],
    ]);
    // The saved row borrows the guest pass the record lacks.
    expect(out.find((c) => c.roomId === 'a')!.guestPass).toBe('gp');
  });

  it('drops rooms already live in this window', () => {
    const out = buildRejoinCandidates([rec('a', 1)], [recent('b', 2)], (id) => id === 'a' || id === 'b');
    expect(out).toEqual([]);
  });
});

describe('pickSessionToJoin', () => {
  const cand = (roomId: string, kind: 'saved' | 'left'): RejoinCandidate => ({
    roomId,
    shareCode: `code-${roomId}`,
    guestPass: kind === 'left' ? 'gp' : null,
    role: 'participant',
    title: `Doc ${roomId}`,
    kind,
    at: Date.now(),
  });
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.pmd-rejoin-btn')];
  const box = () => document.querySelector<HTMLInputElement>('.pmd-rejoin-input')!;
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const key = (k: string) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

  it('lists each session and resolves the clicked one', async () => {
    const pending = pickSessionToJoin([cand('a', 'saved'), cand('b', 'left')]);
    expect(rows().map((b) => b.querySelector('.pmd-rejoin-card-name')!.textContent)).toEqual(['Doc a', 'Doc b']);
    // Same row anatomy as the home screen's Sessions list.
    expect(rows()[0]!.classList.contains('pmd-home-session-open')).toBe(true);
    expect(rows()[0]!.querySelector('.pmd-home-session-role')!.textContent).toBe('JOINED');
    rows()[1]!.click();
    expect(await pending).toEqual({ kind: 'rejoin', shareCode: 'code-b', guestPass: 'gp' });
    expect(document.querySelector('.pmd-rejoin-dialog')).toBeNull();
  });

  it('the paste box comes first and has focus: paste, Enter, joined', async () => {
    const pending = pickSessionToJoin([cand('a', 'saved')]);
    await tick();
    const dialog = document.querySelector('.pmd-rejoin-dialog')!;
    expect(document.activeElement, 'no click needed before pasting').toBe(box());
    // The box sits above the session list.
    const order = [...dialog.querySelectorAll('.pmd-rejoin-input, .pmd-rejoin-list')].map((e) => e.className.includes('input'));
    expect(order[0]).toBe(true);
    expect(order.slice(1)).not.toContain(true);
    box().value = '  cmshare2.room.key.1  ';
    key('Enter');
    expect(await pending).toEqual({ kind: 'code', text: 'cmshare2.room.key.1' });
  });

  it('the Join button submits the box; an empty box does not close the dialog', async () => {
    const pending = pickSessionToJoin([cand('a', 'saved')]);
    await tick();
    const join = document.querySelector<HTMLButtonElement>('.pmd-rejoin-join')!;
    join.click();
    expect(document.querySelector('.pmd-rejoin-dialog'), 'still open').not.toBeNull();
    box().value = 'https://cardmirror.app/#join=abc';
    join.click();
    expect(await pending).toEqual({ kind: 'code', text: 'https://cardmirror.app/#join=abc' });
  });

  it('with nothing to rejoin it is just the box', async () => {
    const pending = pickSessionToJoin([]);
    await tick();
    expect(document.querySelector<HTMLElement>('.pmd-rejoin-section')!.hidden).toBe(true);
    expect(document.activeElement).toBe(box());
    box().value = 'code-x';
    key('Enter');
    expect(await pending).toEqual({ kind: 'code', text: 'code-x' });
  });

  it('forget (left rooms only) removes the row and the remembered room', async () => {
    await saveRecentRoom(recent('b', Date.now()));
    const pending = pickSessionToJoin([cand('a', 'saved'), cand('b', 'left')]);
    const forgets = document.querySelectorAll<HTMLButtonElement>('.pmd-rejoin-forget');
    expect(forgets.length).toBe(1); // saved copies are managed from the home screen
    forgets[0]!.click();
    expect(rows().length).toBe(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(await loadRecentRoom('b')).toBeNull();
    key('Escape');
    expect(await pending).toBeNull();
  });

  it('cancel resolves null', async () => {
    const pending = pickSessionToJoin([cand('a', 'left')]);
    (document.querySelector('.pmd-route-cancel') as HTMLButtonElement).click();
    expect(await pending).toBeNull();
  });
});

describe('finding the right session (2026-10-22)', () => {
  const cand = (roomId: string, title: string, relay?: string): RejoinCandidate => ({
    roomId,
    shareCode: `code-${roomId}`,
    guestPass: null,
    role: 'participant',
    title,
    kind: 'left',
    at: Date.now(),
    ...(relay ? { relay } : {}),
  });
  const visible = () =>
    [...document.querySelectorAll<HTMLElement>('.pmd-rejoin-row')].filter((r) => !r.hidden).map((r) => r.querySelector('.pmd-rejoin-card-name')!.textContent);
  const box = () => document.querySelector<HTMLInputElement>('.pmd-rejoin-input')!;
  const type = (t: string) => {
    box().value = t;
    box().dispatchEvent(new Event('input'));
  };

  it('typing filters the sessions; a pasted code does not', async () => {
    const pending = pickSessionToJoin([cand('a', 'Aff blocks'), cand('b', 'Neg K file')]);
    type('neg');
    expect(visible()).toEqual(['Neg K file']);
    type('cmshare2.room.key.1');
    expect(visible()).toEqual(['Aff blocks', 'Neg K file']);
    document.querySelector<HTMLButtonElement>('.pmd-route-cancel')!.click();
    expect(await pending).toBeNull();
  });

  it('says which relay a session is on, and the pick carries it', async () => {
    settings.set('pairingRelayUrl', '');
    const pending = pickSessionToJoin([cand('a', 'Aff blocks', 'https://relay.example/r/college')]);
    const meta = document.querySelector('.pmd-rejoin-row')!.textContent!;
    expect(meta).toContain('on relay.example/r/college (switches relay)');
    type('college');
    expect(visible()).toEqual(['Aff blocks']);
    document.querySelector<HTMLButtonElement>('.pmd-rejoin-btn')!.click();
    expect(await pending).toEqual({ kind: 'rejoin', shareCode: 'code-a', guestPass: null, relay: 'https://relay.example/r/college' });
  });

  it('who is in a team session', () => {
    expect(whoIsIn({ participants: 0, people: [] })).toBe('Nobody\u2019s in it right now');
    expect(whoIsIn({ participants: 3 })).toBe('3 people in it now');
    expect(whoIsIn({ participants: 2, people: ['Ana', 'Ben'] })).toBe('2 people in it now: Ana and Ben');
    expect(whoIsIn({ participants: 5, people: ['Ana', 'Ben', 'Cy', 'Di'] })).toBe('5 people in it now: Ana, Ben, Cy and 2 others');
    // Names the host listed before everyone (or someone) left.
    expect(whoIsIn({ participants: 0, people: ['Ana', 'Ben'] })).toBe('Nobody\u2019s in it right now');
    expect(whoIsIn({ participants: 1, people: ['Ana', 'Ben'] })).toBe('1 person in it now');
  });

  it('sessions with someone in them come first, each part in its own order', () => {
    const r = (id: string, participants: number) => ({ id, participants });
    expect(activeFirst([r('a', 0), r('b', 2), r('c', 0), r('d', 1)]).map((x) => x.id)).toEqual(['b', 'd', 'a', 'c']);
  });
});

describe('past sessions: this machine and the team (2026-12-07)', () => {
  const local = (roomId: string, usedTo: number, startedBy?: string): PastSession => ({
    roomId,
    title: `Local ${roomId}`,
    role: 'participant',
    details: { ...(startedBy ? { startedBy } : {}), people: [], usedFrom: usedTo - 60_000, usedTo, savedAt: null },
  });
  const teamRow = (roomId: string, endedAt: number, startedBy: string, people: string[] = []): PastTeamRow => ({
    roomId,
    name: `Team ${roomId}`,
    startedBy,
    people,
    createdAt: endedAt - 3_600_000,
    lastActivity: endedAt - 60_000,
    endedAt,
  });

  it('merges by room, newest first; the team fills in a missing starter; skipped rooms stay out', () => {
    const rows = mergePastSessions(
      [local('a', 5_000), local('b', 1_000, 'Jo')],
      [teamRow('a', 4_000, 'Sam'), teamRow('c', 9_000, 'Ana'), teamRow('d', 7_000, 'Ben')],
      (id) => id === 'd',
    );
    expect(rows.map((r) => [r.roomId, !!r.local, r.team?.startedBy ?? null])).toEqual([
      ['c', false, 'Ana'],
      ['a', true, 'Sam'],
      ['b', true, null],
    ]);
    expect(mergePastSessions([local('x', 1)], null).map((r) => r.roomId)).toEqual(['x']);
  });

  it('groups by starter: mine first, then by most recent, unknown last; one starter is not grouped', () => {
    const rows = mergePastSessions(
      [local('u', 8_000)],
      [teamRow('a', 9_000, 'Sam'), teamRow('b', 5_000, 'brian'), teamRow('c', 3_000, 'Sam'), teamRow('d', 7_000, 'Ana')],
    );
    const groups = groupPastByStarter(rows, 'Brian');
    expect(groups.map((g) => [g.label, g.rows.map((r) => r.roomId)])).toEqual([
      ['Started by you', ['b']],
      ['Started by Sam', ['a', 'c']],
      ['Started by Ana', ['d']],
      ['Started by someone else', ['u']],
    ]);
    expect(groupPastByStarter([rows[0]!], 'Brian')).toHaveLength(1);
  });

  it('a team-only past session offers Ask for a copy when the source can ask', async () => {
    const now = Date.now();
    const asked: string[] = [];
    const team: TeamSessionsSource = {
      load: async () => [],
      loadPast: async () => [teamRow('t1', now - 3_600_000, 'Sam')],
      request: async () => ({ ok: true, message: '' }),
      requestState: () => 'none' as const,
      cancelRequest: async () => ({ ok: true, message: '' }),
      askCopy: async (row) => {
        asked.push(row.roomId);
        return { ok: true, message: 'Asked Sam.' };
      },
      copyAsked: () => false,
    };
    const pending = pickSessionToJoin([], team, []);
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
    const btn = document.querySelector<HTMLButtonElement>('.pmd-rejoin-past .pmd-rejoin-ask-copy')!;
    expect(btn.textContent).toBe('Ask for a copy');
    expect(document.querySelector('.pmd-rejoin-past .pmd-rejoin-past-note')).toBeNull();
    btn.click();
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
    expect(asked).toEqual(['t1']);
    expect(btn.textContent).toBe('Asked');
    expect(btn.disabled).toBe(true);
    expect(document.querySelector('.pmd-rejoin-past .pmd-rejoin-team-note')!.textContent).toBe('Asked Sam.');
    document.querySelector<HTMLButtonElement>('.pmd-route-cancel')!.click();
    expect(await pending).toBeNull();
  });

  it('Ask for a copy says when the copy may be gone, and when everyone asked has said so', async () => {
    const now = Date.now();
    const team: TeamSessionsSource = {
      load: async () => [],
      loadPast: async () => [teamRow('old', now - 40 * 86_400_000, 'Sam'), teamRow('gone', now - 3_600_000, 'Ana')],
      request: async () => ({ ok: true, message: '' }),
      requestState: () => 'none' as const,
      cancelRequest: async () => ({ ok: true, message: '' }),
      askCopy: async () => ({ ok: true, message: 'Asked.' }),
      copyAsked: (id) => id === 'gone',
      copyUnavailable: (id) => (id === 'gone' ? ['Ana'] : null),
      copyMayBeGone: (row) => row.roomId === 'old',
    };
    const pending = pickSessionToJoin([], team, []);
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
    const rows = [...document.querySelectorAll<HTMLElement>('.pmd-rejoin-past .pmd-rejoin-row')];
    const row = (name: string) => rows.find((r) => r.textContent!.includes(name))!;
    const old = row('Team old');
    expect(old.querySelector('.pmd-rejoin-past-note')!.textContent).toBe('May be gone');
    expect(old.querySelector<HTMLButtonElement>('.pmd-rejoin-ask-copy')!.textContent).toBe('Ask anyway');
    const gone = row('Team gone').querySelector<HTMLButtonElement>('.pmd-rejoin-ask-copy')!;
    expect(gone.textContent).toBe('Not available');
    expect(gone.disabled).toBe(true);
    expect(gone.title).toContain('Ana doesn\u2019t have it any more');
    document.querySelector<HTMLButtonElement>('.pmd-route-cancel')!.click();
    expect(await pending).toBeNull();
  });

  it('starter keys: me by name or "you", unknowns empty, case-insensitive', () => {
    expect(starterKey('you', 'Brian')).toBe(STARTER_ME);
    expect(starterKey(' brian ', 'Brian')).toBe(STARTER_ME);
    expect(starterKey('Sam', 'Brian')).toBe('sam');
    expect(starterKey('A teammate', 'Brian')).toBe('');
    expect(starterKey(undefined, '')).toBe('');
  });

  it('shows team-only past sessions with who started them, and filters every list by starter', async () => {
    settings.set('pairingDisplayName', 'Brian');
    const now = Date.now();
    const team: TeamSessionsSource = {
      load: async () => [],
      loadPast: async () => [teamRow('t1', now - 3_600_000, 'Sam', ['Sam', 'Ana']), teamRow('t2', now - 7_200_000, 'Brian')],
      request: async () => ({ ok: true, message: '' }),
      requestState: () => 'none' as const,
      cancelRequest: async () => ({ ok: true, message: '' }),
    };
    const pending = pickSessionToJoin([], team, [local('l1', now - 60_000, 'Ana')]);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const names = () =>
      [...document.querySelectorAll<HTMLElement>('.pmd-rejoin-past .pmd-rejoin-row')]
        .filter((r) => !r.hidden)
        .map((r) => r.querySelector('.pmd-rejoin-card-name')!.textContent);
    // Grouped by who started them: mine first, then the most recent.
    expect(names()).toEqual(['Team t2', 'Local l1', 'Team t1']);
    expect(
      [...document.querySelectorAll<HTMLElement>('.pmd-rejoin-past .pmd-rejoin-group-heading')].map((h) => h.textContent),
    ).toEqual(['Started by you (1)', 'Started by Ana (1)', 'Started by Sam (1)']);
    const t1 = document.querySelectorAll<HTMLElement>('.pmd-rejoin-past .pmd-rejoin-row')[2]!;
    expect(t1.textContent).toContain('Started by Sam');
    expect(t1.textContent).toContain('With Sam and Ana');
    expect(t1.textContent).toContain('No copy here');
    expect(t1.querySelector('button')).toBeNull();

    const sel = document.querySelector<HTMLSelectElement>('.pmd-rejoin-starter-select')!;
    expect(document.querySelector<HTMLElement>('.pmd-rejoin-starter')!.hidden).toBe(false);
    expect([...sel.options].map((o) => o.textContent)).toEqual([
      'Started by anyone',
      'Started by me (1)',
      'Started by Ana (1)',
      'Started by Sam (1)',
    ]);
    sel.value = 'sam';
    sel.dispatchEvent(new Event('change'));
    expect(names()).toEqual(['Team t1']);
    expect(
      [...document.querySelectorAll<HTMLElement>('.pmd-rejoin-past .pmd-rejoin-group')].filter((g) => !g.hidden).length,
    ).toBe(1);
    sel.value = STARTER_ME;
    sel.dispatchEvent(new Event('change'));
    expect(names()).toEqual(['Team t2']);
    document.querySelector<HTMLButtonElement>('.pmd-route-cancel')!.click();
    expect(await pending).toBeNull();
  });
});

describe('the filter box', () => {
  const names = (): string[] =>
    [...document.querySelectorAll<HTMLElement>('.pmd-rejoin-row')]
      .filter((r) => !r.hidden)
      .map((r) => r.querySelector('.pmd-rejoin-card-name')!.textContent!);
  const row = (roomId: string, title: string, people: string[]) => ({
    roomId,
    shareCode: `cmshare2.${roomId}`,
    guestPass: null,
    role: 'participant' as const,
    title,
    kind: 'left' as const,
    at: Date.now(),
    details: { startedBy: 'Sam', people, usedFrom: 1, usedTo: 2, savedAt: null },
  });
  const type = (sel: string, v: string): void => {
    const el = document.querySelector<HTMLInputElement>(sel)!;
    el.focus();
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const esc = (): void => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  };

  it('matches words in any order, accents aside, and people the row cuts off', async () => {
    const p = pickSessionToJoin([
      row('a', 'Warming Aff', ['Ana', 'Ben', 'Cy', 'Di', 'Jos\u00e9']),
      row('b', 'Politics DA', ['Ana']),
    ]);
    type('.pmd-rejoin-filter', 'aff warming');
    expect(names()).toEqual(['Warming Aff']);
    type('.pmd-rejoin-filter', 'jose');
    expect(names()).toEqual(['Warming Aff']);
    type('.pmd-rejoin-filter', 'ana');
    expect(names()).toHaveLength(2);
    const none = document.querySelector<HTMLElement>('.pmd-rejoin-no-match')!;
    expect(none.hidden).toBe(true);
    type('.pmd-rejoin-filter', 'zzz');
    expect(names()).toEqual([]);
    expect(none.hidden).toBe(false);
    expect(none.textContent).toContain('zzz');
    // Esc clears the filter first, then closes.
    esc();
    expect(names()).toHaveLength(2);
    esc();
    await expect(p).resolves.toBeNull();
  });

  it('works beside a pasted code, and is hidden with nothing to filter', async () => {
    const p = pickSessionToJoin([row('a', 'Warming Aff', []), row('b', 'Politics DA', [])]);
    type('.pmd-rejoin-input', 'cmview1.abc');
    expect(names()).toHaveLength(2);
    type('.pmd-rejoin-filter', 'politics');
    expect(names()).toEqual(['Politics DA']);
    document.querySelector<HTMLButtonElement>('.pmd-route-cancel')!.click();
    await p;
    const q = pickSessionToJoin([]);
    expect(document.querySelector<HTMLElement>('.pmd-rejoin-filterbar')!.hidden).toBe(true);
    document.querySelector<HTMLButtonElement>('.pmd-route-cancel')!.click();
    await q;
  });
});
