/**
 * The Join session dialog: a box to paste a share code or invite link into
 * — focused, so a new join is paste-and-Enter with no click first — and,
 * below it, the sessions this user can get back into, laid out like the
 * home screen's Sessions list.
 *
 * Two sources, merged by room:
 *  - SAVED sessions (collab-store session records): a copy kept on this
 *    machine, from closing with "keep", a crash, a full room or a failed
 *    resume. Rejoining resumes it, flushing any edits that never synced.
 *  - LEFT sessions (recent rooms): rooms the user left whose credentials
 *    are remembered for a week. Rejoining is a fresh join, while the room
 *    is still alive on the relay.
 * Rooms already live in this window are left out. Either kind rejoins
 * through joinSessionWithCode, which resumes when a record exists.
 *
 * With team sessions (team-sessions.ts) on, a third section lists the
 * team's listed sessions: Join for an open one (its share code is in
 * the listing), Request to join for the rest. It loads after the dialog
 * opens and refreshes while it stays open; with the feature off it never
 * appears.
 *
 * Past sessions are this machine's history files plus, on a relay that
 * keeps them, every session the team listed that has ended (who started
 * it, who was in it, when). A filter box (name, people, date, relay) and a
 * "Started by" choice narrow every list.
 */

import { relativeTime } from '../disk-conflict.js';
import { getElectronHost } from '../host/index.js';
import { pushOverlay, popOverlay } from '../overlay-stack.js';
import { isBackdropClick } from '../backdrop-click.js';
import { installModalKeys, captureFocusForDialog, armDialogFocus } from '../text-prompt.js';
import {
  listSessionRecords,
  listRecentRooms,
  deleteRecentRoom,
  type PersistedSessionRecord,
  type RecentRoomRecord,
} from './collab-store.js';
import { currentRelayTag, relayLabelForTag } from '../pairing/contact-relays.js';
import type { SessionRole } from './session-role.js';
import type { HistoryMeta } from '../host/types.js';
import { settings } from '../settings.js';

export interface RejoinCandidate {
  roomId: string;
  shareCode: string;
  guestPass: string | null;
  role: SessionRole;
  title: string;
  /** 'saved': a local copy to resume; 'left': a remembered room to rejoin. */
  kind: 'saved' | 'left';
  at: number;
  /** The relay the room lives on (contact-relays.ts tag), when recorded. */
  relay?: string;
  /** From the room's session-history file, when this machine kept one. */
  details?: SessionDetails;
}

/** Who and what a session was, from its history file. */
export interface SessionDetails {
  startedBy?: string;
  people: string[];
  /** First and last time this machine was in it. */
  usedFrom: number;
  usedTo: number;
  fileName?: string;
  /** The local file's last save; null = no file (never saved, or gone). */
  savedAt: number | null;
}

/** An ended (or no longer rejoinable) session this machine has history
 *  for: opening it offers its versions as a new document. */
export interface PastSession {
  roomId: string;
  title: string;
  role?: SessionRole;
  details: SessionDetails;
}

/** A team session row for the dialog (team-sessions.ts TeamSessionEntry). */
export interface TeamSessionRow {
  roomId: string;
  name: string;
  startedBy: string;
  participants: number;
  lastActivity: number;
  mode: 'open' | 'request';
  shareCode: string | null;
  /** Who's in it (the host's listing), when it says. */
  people?: string[];
}

/** A teammate's ended session, from the relay (team-sessions.ts
 *  PastTeamSessionEntry). */
export interface PastTeamRow {
  roomId: string;
  name: string;
  startedBy: string;
  people: string[];
  /** The starter's send code (newer listings carry it). */
  startedByCode?: string;
  /** Days the starter's computer keeps history (newer listings carry it). */
  keepDays?: number;
  createdAt: number;
  lastActivity: number;
  endedAt: number;
}

/** One row of Past sessions: this machine's history (`local`), the
 *  team's record (`team`), or both. */
export interface PastRow {
  roomId: string;
  title: string;
  role?: SessionRole;
  local?: SessionDetails;
  team?: PastTeamRow;
  at: number;
}

/** Merge this machine's past sessions with the team's, by room, newest
 *  first. `skip` drops rooms shown elsewhere (recent, live). */
export function mergePastSessions(
  local: readonly PastSession[],
  team: readonly PastTeamRow[] | null,
  skip: (roomId: string) => boolean = () => false,
): PastRow[] {
  const byRoom = new Map((team ?? []).map((t) => [t.roomId, t]));
  const out: PastRow[] = local.map((p) => {
    const t = byRoom.get(p.roomId);
    byRoom.delete(p.roomId);
    return {
      roomId: p.roomId,
      title: p.title || t?.name || '',
      ...(p.role ? { role: p.role } : {}),
      local: p.details,
      ...(t ? { team: t } : {}),
      at: p.details.usedTo,
    };
  });
  for (const t of byRoom.values()) {
    if (skip(t.roomId)) continue;
    out.push({ roomId: t.roomId, title: t.name, team: t, at: t.endedAt || t.lastActivity });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Who started a past session, as its row says it. */
export function pastStarter(p: PastRow): string | undefined {
  return p.local?.startedBy ?? p.team?.startedBy ?? (p.local && p.role === 'host' ? 'you' : undefined);
}

export interface PastGroup {
  /** starterKey: '' unknown, STARTER_ME for this user. */
  key: string;
  label: string;
  rows: PastRow[];
}

/** Past sessions grouped by who started them: your own first, then each
 *  person's, the most recently active first; sessions with no known
 *  starter last. Rows keep their order (newest first) inside a group. */
export function groupPastByStarter(rows: readonly PastRow[], myName: string): PastGroup[] {
  const groups = new Map<string, PastGroup>();
  for (const r of rows) {
    const name = pastStarter(r);
    const key = starterKey(name, myName);
    let g = groups.get(key);
    if (!g) {
      const label = key === STARTER_ME ? 'Started by you' : key ? `Started by ${name!.trim()}` : 'Started by someone else';
      g = { key, label, rows: [] };
      groups.set(key, g);
    }
    g.rows.push(r);
  }
  const rank = (g: PastGroup): number => (g.key === STARTER_ME ? 0 : g.key ? 1 : 2);
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || b.rows[0]!.at - a.rows[0]!.at);
}

/** Who started a row, for the filter: '' unknown, ME for this user. */
export const STARTER_ME = '\u0000me';
export function starterKey(name: string | undefined, myName: string): string {
  const n = (name ?? '').trim().toLowerCase();
  if (!n || n === 'a teammate') return '';
  if (n === 'you' || (myName && n === myName.trim().toLowerCase())) return STARTER_ME;
  return n;
}

/** Where the Team sessions section comes from. `load` resolves null when
 *  the feature is off (no section); `request` resolves a line to show. */
export interface TeamSessionsSource {
  load(): Promise<TeamSessionRow[] | null>;
  request(row: TeamSessionRow): Promise<{ ok: boolean; message: string }>;
  /** What became of this computer's request for a room, if it sent one. */
  requestState(roomId: string): 'none' | 'sent' | 'denied';
  /** Take a sent request back. */
  cancelRequest(row: TeamSessionRow): Promise<{ ok: boolean; message: string }>;
  /** The team's ended sessions (null: the relay doesn't keep them). */
  loadPast?(): Promise<PastTeamRow[] | null>;
  /** Ask someone who was in an ended session for a copy of it. */
  askCopy?(row: PastTeamRow): Promise<{ ok: boolean; message: string }>;
  copyAsked?(roomId: string): boolean;
  /** Everyone asked answered that they don't have it any more: who. */
  copyUnavailable?(roomId: string): string[] | null;
  /** It ended longer ago than whoever would be asked keeps history. */
  copyMayBeGone?(row: PastTeamRow): boolean;
  /** Refresh period while the dialog is open (default 15 s). */
  refreshMs?: number;
}

export const TEAM_REQUEST_SENT_MESSAGE = 'Request sent; you\u2019ll join as soon as someone approves';

export const TEAM_REQUEST_SENT_EMPTY_MESSAGE =
  'Request sent. Nobody\u2019s in that session right now, so it waits for up to a day until someone opens it.';

/** Who's in a team session now: the relay's live count, plus the names the
 *  host last listed. The names can outlive the people (everyone closed the
 *  app), so they show only when the count bears them out. */
export function whoIsIn(row: Pick<TeamSessionRow, 'participants' | 'people'>): string {
  const names = row.people ?? [];
  const n = row.participants;
  if (n === 0) return 'Nobody\u2019s in it right now';
  const count = n === 1 ? '1 person in it now' : `${n} people in it now`;
  if (!names.length || names.length > n) return count;
  const shown = names.slice(0, 3);
  const rest = n - shown.length;
  return `${count}: ${rest > 0 ? `${shown.join(', ')} and ${rest} other${rest === 1 ? '' : 's'}` : shown.join(', ').replace(/, ([^,]*)$/, ' and $1')}`;
}

/** Sessions with someone in them first (someone can answer), otherwise in
 *  the order given (newest activity first). */
export function activeFirst<T extends Pick<TeamSessionRow, 'participants'>>(rows: readonly T[]): T[] {
  return [...rows.filter((r) => r.participants > 0), ...rows.filter((r) => r.participants === 0)];
}


export type RejoinPick =
  | { kind: 'rejoin'; shareCode: string; guestPass: string | null; relay?: string }
  /** A past session: open a version of it from its history file. */
  | { kind: 'history'; roomId: string; title: string }
  /** What was typed or pasted into the box: a share code or an invite link. */
  | { kind: 'code'; text: string };

/** Saved sessions first-class (they hold local edits), then left rooms not
 *  already covered by a saved one; newest first; live rooms dropped. */
export function buildRejoinCandidates(
  records: readonly PersistedSessionRecord[],
  recents: readonly RecentRoomRecord[],
  isLive: (roomId: string) => boolean,
): RejoinCandidate[] {
  const out: RejoinCandidate[] = [];
  const seen = new Set<string>();
  for (const r of records) {
    if (isLive(r.roomId)) continue;
    seen.add(r.roomId);
    const recent = recents.find((x) => x.roomId === r.roomId);
    out.push({
      roomId: r.roomId,
      shareCode: r.shareCode,
      guestPass: r.guestPass ?? recent?.guestPass ?? null,
      role: r.role,
      title: r.docTitle || recent?.docTitle || '',
      kind: 'saved',
      at: r.updatedAt,
      ...((r.relay ?? recent?.relay) ? { relay: r.relay ?? recent?.relay } : {}),
    });
  }
  for (const r of recents) {
    if (seen.has(r.roomId) || isLive(r.roomId)) continue;
    out.push({
      roomId: r.roomId,
      shareCode: r.shareCode,
      guestPass: r.guestPass ?? null,
      role: r.role,
      title: r.docTitle,
      kind: 'left',
      at: r.leftAt ?? r.lastActiveAt,
      ...(r.relay ? { relay: r.relay } : {}),
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

export async function loadRejoinCandidates(isLive: (roomId: string) => boolean): Promise<RejoinCandidate[]> {
  const [records, recents] = await Promise.all([listSessionRecords(), listRecentRooms()]);
  return buildRejoinCandidates(records, recents, isLive);
}

/** This machine's session-history files (desktop; kept 30 days, or 6 months with pastSessionsKeepLonger). */
export async function loadSessionHistory(): Promise<HistoryMeta[]> {
  try {
    return (await getElectronHost()?.listHistory()) ?? [];
  } catch {
    return [];
  }
}

export function detailsFromHistory(m: HistoryMeta): SessionDetails {
  return {
    ...(m.info?.startedBy ? { startedBy: m.info.startedBy } : {}),
    people: m.info?.people ?? [],
    usedFrom: m.startedAt,
    usedTo: m.updatedAt,
    ...(m.info?.fileName ? { fileName: m.info.fileName } : {}),
    savedAt: m.savedAt ?? null,
  };
}

/** Give rejoinable rows their history details, and list every other
 *  history file as a past session (newest first). Rooms live in this
 *  window are neither. */
export function withSessionHistory(
  candidates: readonly RejoinCandidate[],
  history: readonly HistoryMeta[],
  isLive: (roomId: string) => boolean,
): { candidates: RejoinCandidate[]; past: PastSession[] } {
  const byRoom = new Map(history.map((m) => [m.roomId, m]));
  const out = candidates.map((c) => {
    const m = byRoom.get(c.roomId);
    return m ? { ...c, details: detailsFromHistory(m) } : c;
  });
  const listed = new Set(candidates.map((c) => c.roomId));
  const past = history
    .filter((m) => !listed.has(m.roomId) && !isLive(m.roomId))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((m) => ({
      roomId: m.roomId,
      title: m.docTitle,
      ...(m.info?.role ? { role: m.info.role } : {}),
      details: detailsFromHistory(m),
    }));
  return { candidates: out, past };
}

const fmtDay = (t: number): string =>
  new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtTime = (t: number): string => new Date(t).toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' });

/** "Nov 9, 3:10 PM – 5:42 PM" (one day) or "Nov 9, 3:10 PM – Nov 10, 9:02 AM". */
export function usedRange(from: number, to: number): string {
  if (!from || !to || to - from < 60_000) return fmtDay(to || from);
  const sameDay = new Date(from).toDateString() === new Date(to).toDateString();
  return `${fmtDay(from)} \u2013 ${sameDay ? fmtTime(to) : fmtDay(to)}`;
}

/** "Alex, Sam, Jo and 2 others". */
export function namesLine(names: readonly string[], max = 4): string {
  const shown = names.slice(0, max);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} and ${rest} other${rest === 1 ? '' : 's'}`;
  return shown.join(', ').replace(/, ([^,]*)$/, ' and $1');
}

/** The local-file part of a row: "Aff.cmir · saved 2h ago". */
export function fileLine(d: Pick<SessionDetails, 'fileName' | 'savedAt'>): string {
  const name = d.fileName && !/^untitled\b/iu.test(d.fileName) ? d.fileName : '';
  if (d.savedAt) return `${name || 'Your copy'} \u00b7 saved ${relativeTime(d.savedAt)}`;
  return name ? `${name} \u00b7 not saved` : 'not saved to a file';
}

/** A row's body: the name first and largest, then who started it, then
 *  who was in it, then when and the local file. Lines with nothing to
 *  say are left out. Returns the text the filter matches; `everyone` adds
 *  names the people line cuts to "and 2 others". */
function fillSessionBody(
  body: HTMLElement,
  o: { title: string; chip?: string; startedBy?: string; people?: string; when?: string; extra?: string; everyone?: readonly string[] },
): string {
  const top = document.createElement('span');
  top.className = 'pmd-rejoin-card-top';
  const name = document.createElement('span');
  name.className = 'pmd-rejoin-card-name';
  name.textContent = o.title || 'Collaboration session';
  name.title = name.textContent;
  top.appendChild(name);
  if (o.chip) {
    const chip = document.createElement('span');
    chip.className = 'pmd-home-recent-format pmd-home-session-role pmd-rejoin-card-chip';
    chip.textContent = o.chip;
    top.appendChild(chip);
  }
  body.appendChild(top);
  const line = (cls: string, text: string | undefined): void => {
    if (!text) return;
    const el = document.createElement('span');
    el.className = cls;
    el.textContent = text;
    el.title = text;
    body.appendChild(el);
  };
  line('pmd-rejoin-card-by', o.startedBy ? `Started by ${o.startedBy}` : undefined);
  line('pmd-rejoin-card-meta', o.people);
  line('pmd-rejoin-card-meta', o.when);
  line('pmd-rejoin-card-meta', o.extra);
  return [o.title, o.startedBy, o.people, o.when, o.extra, ...(o.everyone ?? [])].filter(Boolean).join(' ');
}

const roleChip = (role: SessionRole | undefined): string | undefined =>
  role === 'host' ? 'HOST' : role === 'spectator' ? 'WATCHED' : role === 'participant' ? 'JOINED' : undefined;

function detailLines(d: SessionDetails | undefined, role: SessionRole | undefined): {
  startedBy?: string;
  people?: string;
  when?: string;
} {
  if (!d) return {};
  const startedBy = d.startedBy ?? (role === 'host' ? 'you' : undefined);
  const people = d.people.length ? `With ${namesLine(d.people)}` : undefined;
  const when = `Used ${usedRange(d.usedFrom, d.usedTo)} \u00b7 ${fileLine(d)}`;
  return { ...(startedBy ? { startedBy } : {}), ...(people ? { people } : {}), when };
}

function describe(c: RejoinCandidate): string {
  // "last here", not "left": a crash records no leave time.
  const when = c.kind === 'saved' ? `saved ${relativeTime(c.at)}` : `last here ${relativeTime(c.at)}`;
  if (!c.relay) return when;
  const here = c.relay === currentRelayTag();
  return `${when} \u00b7 on ${relayLabelForTag(c.relay)}${here ? '' : ' (switches relay)'}`;
}

/** Typed text that is a code or link, not a search. */
const looksLikeCode = (t: string): boolean => /^cmshare|^cmview|#|^https?:/i.test(t.trim());

/** Lower case, accents dropped, so "jose" finds "Jos\u00e9". */
const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Whether a row's text has every word of `query`, in any order. */
export function matchesSessionFilter(text: string, query: string): boolean {
  const hay = fold(text);
  return fold(query).split(/\s+/).every((w) => hay.includes(w));
}

/** The dialog. Resolves with a session to rejoin, the text entered in the
 *  box, or null on cancel. With no candidates it is just the box. */
export function pickSessionToJoin(
  candidates: RejoinCandidate[],
  team?: TeamSessionsSource,
  past: readonly PastSession[] = [],
): Promise<RejoinPick | null> {
  return new Promise((resolve) => {
    const restoreFocus = captureFocusForDialog();
    const overlayToken = pushOverlay();
    const overlay = document.createElement('div');
    overlay.className = 'pmd-route-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'pmd-route-dialog pmd-rejoin-dialog';

    const header = document.createElement('div');
    header.className = 'pmd-route-header';
    header.textContent = 'Join or rejoin a session';
    dialog.appendChild(header);

    let settled = false;
    let removeKeys = (): void => {};
    let teamTimer: ReturnType<typeof setInterval> | null = null;
    const finish = (value: RejoinPick | null): void => {
      if (settled) return;
      settled = true;
      if (teamTimer !== null) clearInterval(teamTimer);
      popOverlay(overlayToken);
      overlay.remove();
      removeKeys();
      restoreFocus();
      resolve(value);
    };

    // ── Paste box: first, and focused ─────────────────────────────────
    const entry = document.createElement('div');
    entry.className = 'pmd-rejoin-entry';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'pmd-text-prompt-input pmd-rejoin-input';
    input.placeholder = 'Paste a session code or invite link';
    input.setAttribute('aria-label', 'Session code or invite link');
    input.autocomplete = 'off';
    input.spellcheck = false;
    entry.appendChild(input);
    const join = document.createElement('button');
    join.type = 'button';
    join.className = 'pmd-text-prompt-ok pmd-rejoin-join';
    join.textContent = 'Join';
    const submit = (): void => {
      const text = input.value.trim();
      if (text) finish({ kind: 'code', text });
      else input.focus();
    };
    join.addEventListener('click', submit);
    // The filter box narrows every list below by name, people, date and
    // relay (words typed in the code box count too); "Started by" narrows
    // them to one person's sessions.
    const myName = settings.get('pairingDisplayName');
    const filterBar = document.createElement('div');
    filterBar.className = 'pmd-rejoin-filterbar';
    const filter = document.createElement('input');
    filter.type = 'text';
    filter.className = 'pmd-text-prompt-input pmd-rejoin-filter';
    filter.placeholder = 'Type to filter sessions';
    filter.setAttribute('aria-label', 'Filter sessions');
    filter.autocomplete = 'off';
    filter.spellcheck = false;
    filterBar.appendChild(filter);
    const noMatch = document.createElement('div');
    noMatch.className = 'pmd-rejoin-no-match';
    noMatch.setAttribute('role', 'status');
    noMatch.hidden = true;
    const starterBar = document.createElement('div');
    starterBar.className = 'pmd-rejoin-starter';
    starterBar.hidden = true;
    const starterSel = document.createElement('select');
    starterSel.className = 'pmd-rejoin-starter-select';
    starterSel.setAttribute('aria-label', 'Started by');
    starterBar.appendChild(starterSel);
    const applyFilter = (): void => {
      const typed = input.value.trim();
      const q = `${looksLikeCode(typed) ? '' : typed} ${filter.value}`.trim();
      const who = starterSel.value;
      let shown = 0;
      let total = 0;
      for (const el of dialog.querySelectorAll<HTMLElement>('.pmd-rejoin-row')) {
        el.hidden =
          (q !== '' && !matchesSessionFilter(el.dataset['search'] ?? '', q)) ||
          (who !== '' && el.dataset['starter'] !== who);
        total++;
        if (!el.hidden) shown++;
      }
      noMatch.hidden = total === 0 || shown > 0;
      noMatch.textContent = noMatch.hidden ? '' : q ? `No sessions match \u201c${q}\u201d.` : 'No sessions match.';
      for (const g of dialog.querySelectorAll<HTMLElement>('.pmd-rejoin-group')) {
        g.hidden = [...g.querySelectorAll<HTMLElement>('.pmd-rejoin-row')].every((r) => r.hidden);
      }
      for (const sec of dialog.querySelectorAll<HTMLElement>('.pmd-rejoin-section')) {
        const rows = sec.querySelectorAll<HTMLElement>('.pmd-rejoin-row');
        sec.classList.toggle('pmd-rejoin-section-filtered', rows.length > 0 && [...rows].every((r) => r.hidden));
      }
    };
    /** Rebuild the Started by choices from the rows now shown. */
    const refreshStarters = (): void => {
      const counts = new Map<string, { label: string; n: number }>();
      for (const el of dialog.querySelectorAll<HTMLElement>('.pmd-rejoin-row')) {
        const key = el.dataset['starter'] ?? '';
        if (!key) continue;
        const c = counts.get(key);
        if (c) c.n++;
        else counts.set(key, { label: key === STARTER_ME ? 'me' : (el.dataset['starterName'] ?? key), n: 1 });
      }
      const keep = starterSel.value;
      starterSel.innerHTML = '';
      const add = (value: string, text: string): void => {
        const o = document.createElement('option');
        o.value = value;
        o.textContent = text;
        starterSel.appendChild(o);
      };
      add('', 'Started by anyone');
      const mine = counts.get(STARTER_ME);
      if (mine) add(STARTER_ME, `Started by me (${mine.n})`);
      [...counts.entries()]
        .filter(([k]) => k !== STARTER_ME)
        .sort((a, b) => b[1].n - a[1].n || a[1].label.localeCompare(b[1].label))
        .forEach(([k, v]) => add(k, `Started by ${v.label} (${v.n})`));
      starterSel.value = counts.has(keep) ? keep : '';
      starterBar.hidden = counts.size < 2 && !starterSel.value;
      filterBar.hidden = !filter.value && !dialog.querySelector('.pmd-rejoin-row');
    };
    const markStarter = (el: HTMLElement, name: string | undefined): void => {
      el.dataset['starter'] = starterKey(name, myName);
      if (name) el.dataset['starterName'] = name.trim();
    };
    input.addEventListener('input', applyFilter);
    filter.addEventListener('input', applyFilter);
    starterSel.addEventListener('change', applyFilter);
    entry.appendChild(join);
    dialog.appendChild(entry);
    filterBar.appendChild(starterBar);
    dialog.appendChild(filterBar);

    // The lists share one scrolling body between the box and the footer, so
    // the dialog never grows past the window and Cancel stays on screen.
    const body = document.createElement('div');
    body.className = 'pmd-rejoin-body';
    body.appendChild(noMatch);
    dialog.appendChild(body);

    // ── Sessions to get back into ─────────────────────────────────────
    const section = document.createElement('div');
    section.className = 'pmd-rejoin-section';
    const heading = document.createElement('div');
    heading.className = 'pmd-rejoin-heading';
    heading.textContent = 'Recent sessions';
    section.appendChild(heading);
    const list = document.createElement('div');
    list.className = 'pmd-home-sessions pmd-rejoin-list';
    list.setAttribute('role', 'list');
    section.appendChild(list);
    body.appendChild(section);

    const renderRows = (): void => {
      list.innerHTML = '';
      section.hidden = candidates.length === 0;
      for (const c of candidates) {
        // Same row as the home screen's Sessions list (same classes).
        const wrap = document.createElement('div');
        wrap.className = 'pmd-home-session pmd-rejoin-row';
        wrap.setAttribute('role', 'listitem');

        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'pmd-home-session-open pmd-rejoin-btn';
        row.title = c.kind === 'saved' ? 'Rejoin with your saved copy (syncs your edits)' : 'Rejoin this session';
        row.classList.add('pmd-rejoin-card');
        const search = fillSessionBody(row, {
          title: c.title,
          chip: c.role === 'host' ? 'HOST' : c.role === 'spectator' ? 'WATCHING' : 'JOINED',
          ...detailLines(c.details, c.role),
          extra: describe(c),
          ...(c.details ? { everyone: c.details.people } : {}),
        });
        row.addEventListener('click', () =>
          finish({ kind: 'rejoin', shareCode: c.shareCode, guestPass: c.guestPass, ...(c.relay ? { relay: c.relay } : {}) }),
        );
        wrap.dataset['search'] = search;
        markStarter(wrap, c.details?.startedBy ?? (c.role === 'host' ? 'you' : undefined));
        wrap.appendChild(row);

        // Forgetting a LEFT room only drops its remembered credentials.
        // Saved copies are managed from the home screen's Sessions list,
        // whose ✕ also offers a host End.
        if (c.kind === 'left') {
          const forget = document.createElement('button');
          forget.type = 'button';
          forget.className = 'pmd-home-session-forget pmd-rejoin-forget';
          forget.textContent = '✕';
          forget.title = 'Forget this session';
          forget.setAttribute('aria-label', `Forget ${c.title || 'this session'}`);
          forget.addEventListener('click', () => {
            void deleteRecentRoom(c.roomId).catch(() => {});
            candidates = candidates.filter((x) => x.roomId !== c.roomId);
            renderRows();
            refreshStarters();
            applyFilter();
            input.focus();
          });
          wrap.appendChild(forget);
        } else {
          // Same width as a ✕, so every row's time lines up.
          const spacer = document.createElement('span');
          spacer.className = 'pmd-home-session-forget pmd-rejoin-spacer';
          spacer.textContent = '✕';
          spacer.setAttribute('aria-hidden', 'true');
          wrap.appendChild(spacer);
        }
        list.appendChild(wrap);
      }
    };
    renderRows();

    // ── Team sessions (relay extension; absent when off) ──────────────
    if (team) {
      const teamSection = document.createElement('div');
      teamSection.className = 'pmd-rejoin-section pmd-rejoin-team';
      teamSection.hidden = true;
      const teamHeading = document.createElement('div');
      teamHeading.className = 'pmd-rejoin-heading';
      teamHeading.textContent = 'Team sessions';
      teamSection.appendChild(teamHeading);
      const teamList = document.createElement('div');
      teamList.className = 'pmd-home-sessions pmd-rejoin-list';
      teamList.setAttribute('role', 'list');
      teamSection.appendChild(teamList);
      const teamNote = document.createElement('div');
      teamNote.className = 'pmd-rejoin-team-note';
      teamNote.hidden = true;
      teamSection.appendChild(teamNote);
      body.appendChild(teamSection);

      /** Rooms with a request or a cancel on its way (survives a refresh). */
      const busy = new Map<string, string>();
      let teamRows: TeamSessionRow[] = [];
      let focusRoom: string | undefined;
      const showTeam = (): void => {
        // The rows are rebuilt: keep the keyboard focus on the same session,
        // also across the moment its button is disabled (focus on nothing).
        const at = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.pmd-rejoin-team .pmd-rejoin-row')?.dataset['room'];
        if (at || document.activeElement !== document.body) focusRoom = at;
        renderTeam(teamRows);
        refreshStarters();
        applyFilter();
        if (focusRoom === undefined) return;
        [...teamList.querySelectorAll<HTMLElement>('.pmd-rejoin-row')]
          .find((el) => el.dataset['room'] === focusRoom)
          ?.querySelector<HTMLElement>('button:not(:disabled)')
          ?.focus();
      };
      const act = (r: TeamSessionRow, label: string, run: () => Promise<{ ok: boolean; message: string }>): void => {
        busy.set(r.roomId, label);
        showTeam();
        void run()
          .catch(() => ({ ok: false, message: 'Something went wrong. Try again.' }))
          .then((res) => {
            busy.delete(r.roomId);
            if (settled) return;
            teamNote.hidden = false;
            teamNote.textContent = res.message;
            showTeam();
          });
      };
      const renderTeam = (rows: TeamSessionRow[]): void => {
        teamList.innerHTML = '';
        teamSection.hidden = rows.length === 0;
        for (const r of rows) {
          const wrap = document.createElement('div');
          wrap.className = 'pmd-home-session pmd-rejoin-row';
          wrap.dataset['room'] = r.roomId;
          wrap.setAttribute('role', 'listitem');
          const info = document.createElement('div');
          info.className = 'pmd-home-session-open pmd-rejoin-team-info pmd-rejoin-card';
          const search = fillSessionBody(info, {
            title: r.name,
            startedBy: r.startedBy,
            people: whoIsIn(r),
            ...(r.people ? { everyone: r.people } : {}),
            ...(r.lastActivity > 0 ? { when: `Active ${relativeTime(r.lastActivity)}` } : {}),
          });
          wrap.appendChild(info);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'pmd-rejoin-team-btn';
          const note = (text: string, title: string): void => {
            const el = document.createElement('span');
            el.className = 'pmd-rejoin-past-note';
            el.textContent = text;
            el.title = title;
            wrap.appendChild(el);
          };
          const state = team.requestState(r.roomId);
          const working = busy.get(r.roomId);
          if (r.mode === 'open' && r.shareCode) {
            btn.textContent = 'Join';
            const code = r.shareCode;
            btn.addEventListener('click', () => finish({ kind: 'rejoin', shareCode: code, guestPass: null }));
          } else if (working) {
            btn.textContent = working;
            btn.disabled = true;
          } else if (state === 'sent') {
            note('Request sent', 'Waiting for someone in the session to approve it');
            btn.textContent = 'Cancel request';
            btn.addEventListener('click', () => act(r, 'Cancelling\u2026', () => team.cancelRequest(r)));
          } else {
            if (state === 'denied') note('Not approved', 'Someone in the session turned your request down');
            btn.textContent = state === 'denied' ? 'Ask again' : 'Request to join';
            btn.addEventListener('click', () => act(r, 'Sending\u2026', () => team.request(r)));
          }
          wrap.appendChild(btn);
          wrap.dataset['search'] = search;
          markStarter(wrap, r.startedBy);
          teamList.appendChild(wrap);
        }
      };
      const loadTeam = (): void => {
        void team.load().then(
          (rows) => {
            if (settled || !rows) return;
            teamRows = activeFirst(rows);
            showTeam();
          },
          () => {},
        );
      };
      loadTeam();
      teamTimer = setInterval(loadTeam, team.refreshMs ?? 15_000);
    }

    // ── Past sessions: this machine's history (30 days) and the team's ─
    {
      const pastSection = document.createElement('div');
      pastSection.className = 'pmd-rejoin-section pmd-rejoin-past';
      const pastHeading = document.createElement('div');
      pastHeading.className = 'pmd-rejoin-heading';
      pastSection.appendChild(pastHeading);
      const pastList = document.createElement('div');
      pastList.className = 'pmd-home-sessions pmd-rejoin-list';
      pastList.setAttribute('role', 'list');
      pastSection.appendChild(pastList);
      const pastNote = document.createElement('div');
      pastNote.className = 'pmd-rejoin-team-note';
      pastNote.setAttribute('role', 'status');
      pastNote.hidden = true;
      pastSection.appendChild(pastNote);
      body.appendChild(pastSection);
      const shownElsewhere = (roomId: string): boolean => candidates.some((c) => c.roomId === roomId);
      const renderPast = (rows: readonly PastRow[]): void => {
        pastList.innerHTML = '';
        pastSection.hidden = rows.length === 0;
        pastHeading.textContent = rows.length > 5 ? `Past sessions (${rows.length})` : 'Past sessions';
        // Grouped by who started them once more than one person has.
        const groups = groupPastByStarter(rows, myName);
        const grouped = groups.length > 1;
        for (const group of groups) {
          let into: HTMLElement = pastList;
          if (grouped) {
            into = document.createElement('div');
            into.className = 'pmd-rejoin-group';
            into.setAttribute('role', 'group');
            into.setAttribute('aria-label', group.label);
            const gh = document.createElement('div');
            gh.className = 'pmd-rejoin-group-heading';
            gh.textContent = `${group.label} (${group.rows.length})`;
            into.appendChild(gh);
            pastList.appendChild(into);
          }
          for (const p of group.rows) {
          const wrap = document.createElement('div');
          wrap.className = 'pmd-home-session pmd-rejoin-row';
          wrap.setAttribute('role', 'listitem');
          const info = document.createElement('div');
          info.className = 'pmd-home-session-open pmd-rejoin-team-info pmd-rejoin-card';
          const t = p.team;
          const lines = p.local ? detailLines(p.local, p.role) : {};
          const startedBy = p.local?.startedBy ?? t?.startedBy ?? lines.startedBy;
          const people =
            lines.people ?? (t?.people.length ? `With ${namesLine(t.people)}` : undefined);
          const when =
            lines.when ??
            (t ? `${usedRange(t.createdAt, t.lastActivity)} \u00b7 ended ${relativeTime(t.endedAt || t.lastActivity)}` : undefined);
          const chip = p.local ? roleChip(p.role) : 'TEAM';
          wrap.dataset['search'] = fillSessionBody(info, {
            title: p.title,
            ...(chip ? { chip } : {}),
            ...(startedBy ? { startedBy } : {}),
            ...(people ? { people } : {}),
            ...(when ? { when } : {}),
            everyone: [...(p.local?.people ?? []), ...(t?.people ?? [])],
          });
          markStarter(wrap, startedBy);
          wrap.appendChild(info);
          if (p.local) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pmd-rejoin-team-btn';
            btn.textContent = 'Open a copy';
            btn.title = 'Pick a point in this session and open it as a new document';
            btn.addEventListener('click', () => finish({ kind: 'history', roomId: p.roomId, title: p.title }));
            wrap.appendChild(btn);
          } else if (t && team?.askCopy) {
            const asked = team.copyAsked?.(p.roomId) ?? false;
            const gone = team.copyMayBeGone?.(t) ?? false;
            const who = startedBy && startedBy !== 'A teammate' ? startedBy : 'whoever ran it';
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pmd-rejoin-team-btn pmd-rejoin-ask-copy';
            const show = (): void => {
              const none = team.copyUnavailable?.(p.roomId) ?? null;
              if (none) {
                btn.textContent = 'Not available';
                btn.disabled = true;
                btn.title = `${none.join(', ')} ${none.length === 1 ? 'doesn\u2019t' : 'don\u2019t'} have it any more.`;
              }
            };
            btn.textContent = asked ? 'Asked' : gone ? 'Ask anyway' : 'Ask for a copy';
            btn.disabled = asked;
            btn.title = gone
              ? `This computer wasn\u2019t in this session, and it ended longer ago than ${who}\u2019s computer keeps sessions, so it may be gone. You\u2019ll hear back either way.`
              : `This computer wasn\u2019t in this session. Ask ${who} to send you the document as it ended.`;
            show();
            if (gone && !btn.disabled) {
              const note = document.createElement('span');
              note.className = 'pmd-rejoin-past-note';
              note.textContent = 'May be gone';
              note.title = btn.title;
              wrap.appendChild(note);
            }
            btn.addEventListener('click', () => {
              btn.disabled = true;
              btn.textContent = 'Asking\u2026';
              void team.askCopy!(t).then((res) => {
                btn.textContent = res.ok ? 'Asked' : gone ? 'Ask anyway' : 'Ask for a copy';
                btn.disabled = res.ok;
                pastNote.hidden = false;
                pastNote.textContent = res.message;
              });
            });
            wrap.appendChild(btn);
          } else {
            const note = document.createElement('span');
            note.className = 'pmd-rejoin-past-note';
            note.textContent = 'No copy here';
            note.title = `This computer wasn\u2019t in this session, so it has no copy. ${
              startedBy && startedBy !== 'A teammate' ? `Ask ${startedBy}` : 'Ask whoever ran it'
            } for the file.`;
            wrap.appendChild(note);
          }
          into.appendChild(wrap);
          }
        }
      };
      renderPast(mergePastSessions(past, null));
      void team
        ?.loadPast?.()
        .then(
          (rows) => {
            if (settled || !rows) return;
            renderPast(mergePastSessions(past, rows, shownElsewhere));
            refreshStarters();
            applyFilter();
          },
          () => {},
        );
    }
    refreshStarters();

    const footer = document.createElement('div');
    footer.className = 'pmd-rejoin-footer';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'pmd-route-cancel';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => finish(null));
    footer.appendChild(cancel);
    dialog.appendChild(footer);

    overlay.appendChild(dialog);
    overlay.addEventListener('click', (e) => {
      if (isBackdropClick(e, overlay)) finish(null);
    });
    removeKeys = installModalKeys(dialog, overlayToken, (e) => {
      if (e.key === 'Escape') {
        // In a filled filter box, Esc clears it first.
        if (document.activeElement === filter && filter.value) {
          filter.value = '';
          applyFilter();
          return true;
        }
        finish(null);
        return true;
      }
      // Enter in the box joins; on a row or a button it activates that.
      if (e.key === 'Enter' && document.activeElement === input) {
        submit();
        return true;
      }
      return false;
    });
    document.body.appendChild(overlay);
    armDialogFocus(dialog, 'dialog', 'Join or rejoin a session');
    // The box takes focus: paste, Enter. (After the dialog's own focus, as
    // the text prompt does.)
    setTimeout(() => input.focus(), 0);
    // A session code or invite link already on the clipboard (the host just
    // sent it in a chat) fills the box, selected, so Enter joins and any
    // typing replaces it. Desktop only: a browser would ask for clipboard
    // permission.
    void getElectronHost()
      ?.clipboardReadText()
      .then((clip) => {
        const text = looksLikeSessionCode(clip);
        if (!text || settled || input.value) return;
        input.value = text;
        input.select();
      })
      .catch(() => {});
  });
}

/** The clipboard text when it is exactly one session code or join link
 *  (cmshare1/2, cmview1, or an https link with #join=…), else null. */
export function looksLikeSessionCode(clip: unknown): string | null {
  if (typeof clip !== 'string') return null;
  const t = clip.trim();
  if (!t || t.length > 2048 || /\s/.test(t)) return null;
  const code = /^(?:cmshare[12]|cmview1)\./;
  if (code.test(t)) return t;
  const hash = t.indexOf('#');
  if (/^https?:\/\//.test(t) && hash > 0) {
    const join = new URLSearchParams(t.slice(hash + 1)).get('join') ?? '';
    if (code.test(join)) return t;
  }
  return null;
}
