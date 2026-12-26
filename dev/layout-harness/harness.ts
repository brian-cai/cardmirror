/**
 * Layout harness (dev/CI only): opens each dialog with large fixture data so
 * scripts/layout-check.cjs can check it fits the window. Scenarios call the
 * dialog functions directly (no clicking through the app), so they open the
 * same way every run.
 *
 * Adding a dialog: add a scenario here that opens it with the most content a
 * real user could have (long names, many rows), and list its class in
 * coverage.ts. tests/editor/layout-coverage.test.ts fails while a dialog
 * class in style.css is in neither list.
 */
import { checkDialog, checkPopup, openDialogs, openPopups, type Violation } from './checks.js';
import { COVERED } from './coverage.js';
import { pickSessionToJoin, type PastSession, type PastTeamRow, type RejoinCandidate, type TeamSessionRow } from '../../src/editor/collab/rejoin-picker.js';
import { alertDialog, confirmDialog, promptForChoice, promptForRouteChoice, promptForText } from '../../src/editor/text-prompt.js';
import { closeSettings, openSettings } from '../../src/editor/settings-ui.js';
import { visibleCategoryTabs } from '../../src/editor/settings-categories.js';
import { pickRecipient } from '../../src/editor/pairing/send-to-recipient.js';
import { openAddRelayDialog } from '../../src/editor/collab/relay-add-ui.js';
import { promptSendCustom } from '../../src/editor/pairing/send-custom-ui.js';
import { settings } from '../../src/editor/settings.js';
import { showNavContextMenu } from '../../src/editor/nav-panel.js';
import { quickCardSearchUI } from '../../src/editor/quick-card-search-ui.js';
import { openDocMenu } from '../../src/editor/doc-menu-ui.js';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 12, 18);
const LONG_NAME = 'Neg vs Lincoln HS Quarterfinals — 1AC Space Militarization Aff (Golden Dome)';
const PEOPLE = ['Ana Lopez', 'Ben Wu', 'Sam Lee', 'Priya Natarajan', 'Jordan Okafor-Smith', 'Mia Chen'];

const details = (i: number) => ({
  startedBy: PEOPLE[i % PEOPLE.length],
  people: PEOPLE.slice(0, 2 + (i % 4)),
  usedFrom: NOW - (i + 3) * DAY,
  usedTo: NOW - i * DAY,
  fileName: `${LONG_NAME} ${i}.docx`,
  savedAt: i % 3 ? NOW - i * DAY : null,
});

function recent(n: number): RejoinCandidate[] {
  return Array.from({ length: n }, (_, i) => ({
    roomId: `room-${i}`,
    shareCode: `cmshare2.${'x'.repeat(40)}${i}`,
    guestPass: null,
    role: i % 2 ? 'participant' : 'host',
    title: `${LONG_NAME} ${i}`,
    kind: i % 2 ? 'left' : 'saved',
    at: NOW - i * DAY,
    details: details(i),
  }));
}

function teamRows(n: number): TeamSessionRow[] {
  return Array.from({ length: n }, (_, i) => ({
    roomId: `team-${i}`,
    name: `${LONG_NAME} (team ${i})`,
    startedBy: PEOPLE[i % PEOPLE.length]!,
    participants: 1 + (i % 7),
    lastActivity: NOW - i * 60_000,
    mode: i % 2 ? 'request' : 'open',
    shareCode: i % 2 ? null : `cmshare2.team${i}`,
    people: PEOPLE.slice(0, 1 + (i % 6)),
  }));
}

function past(n: number): PastSession[] {
  return Array.from({ length: n }, (_, i) => ({ roomId: `past-${i}`, title: `${LONG_NAME} (past ${i})`, role: 'host', details: details(i) }));
}

function teamPast(n: number): PastTeamRow[] {
  return Array.from({ length: n }, (_, i) => ({
    roomId: `team-past-${i}`,
    name: `${LONG_NAME} (team past ${i})`,
    startedBy: PEOPLE[i % PEOPLE.length]!,
    people: PEOPLE.slice(0, 1 + (i % 6)),
    createdAt: NOW - (i + 1) * DAY,
    lastActivity: NOW - i * DAY - 3_600_000,
    endedAt: NOW - i * DAY,
  }));
}

const team = (rows: TeamSessionRow[], pastRows: PastTeamRow[] = []) => ({
  load: async () => rows,
  loadPast: async () => pastRows,
  request: async () => ({ ok: true, message: 'Request sent' }),
  requestState: (id: string) => (id.endsWith('1') ? ('sent' as const) : id.endsWith('3') ? ('denied' as const) : ('none' as const)),
  cancelRequest: async () => ({ ok: true, message: 'Request cancelled.' }),
  askCopy: async () => ({ ok: true, message: 'Asked Ana Lopez. The copy arrives in your Inbox when they send it.' }),
  copyAsked: () => false,
  // Every Ask state shows somewhere: May be gone + Ask anyway on the
  // widest row variant, Not available on another.
  copyUnavailable: (id: string) => (id === 'team-past-1' ? ['Ana Lopez'] : null),
  copyMayBeGone: (row: PastTeamRow) => row.roomId !== 'team-past-1',
  refreshMs: 3_600_000,
});

// The first-run tour would sit over every screenshot.
settings.set('hasSeenUiTour', true);

const LONG_TEXT = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: the card you sent to Ana Lopez could not be delivered because the relay at https://relay.example-team-with-a-long-name.org/v1/mailbox/cmk1.${'q'.repeat(43)} refused it.`).join('\n');

/** Scenario name → what it opens. Each must leave a dialog open. */
export const SCENARIOS: Record<string, () => void> = {
  'join-empty': () => void pickSessionToJoin([]),
  'join-full': () => void pickSessionToJoin(recent(30), team(teamRows(30), teamPast(200)), past(30)),
  'alert-long': () => void alertDialog(LONG_TEXT, { title: 'Some cards were not delivered' }),
  'confirm-long': () => void confirmDialog(LONG_TEXT),
  'choice-many': () =>
    void promptForChoice({
      message: 'Which relay should this go to?',
      detail: LONG_TEXT.slice(0, 600),
      choices: Array.from({ length: 4 }, (_, i) => ({ value: `r${i}`, label: `Relay ${i}: ${LONG_NAME}` })),
    }),
  'route-choice-many': () =>
    void promptForRouteChoice({
      message: 'This document is in a co-editing session. What should happen to it?',
      detail: LONG_TEXT,
      choices: Array.from({ length: 4 }, (_, i) => ({ value: `c${i}`, label: `Choice ${i + 1}`, description: `Write to the existing file, then close. ${LONG_NAME}` })),
    }),
  'send-to-many': () =>
    void pickRecipient(
      Array.from({ length: 80 }, (_, i) => ({
        kind: i % 5 ? 'partner' : 'group',
        ref: `r${i}`,
        label: `${PEOPLE[i % PEOPLE.length]} ${i} — ${LONG_NAME}`,
        sub: i % 5 ? `cmk1.${'a'.repeat(43)}` : `${3 + (i % 9)} people`,
        hidden: i > 70,
      })),
    ),
  'add-relay': () => void openAddRelayDialog(),
  'send-custom-many': () => {
    settings.set(
      'pairingPartners',
      Array.from({ length: 80 }, (_, i) => ({ code: `cmk1.${String(i).padStart(43, 'a')}`, name: `${PEOPLE[i % PEOPLE.length]} ${i} — ${LONG_NAME}` })),
    );
    void promptSendCustom(
      Array.from({ length: 12 }, (_, i) => ({ type: 'card', label: `${LONG_NAME} card ${i}`, subject: i ? undefined : LONG_NAME, sliceJson: null })),
    );
  },
  'text-prompt': () =>
    void promptForText({ message: `Rename “${LONG_NAME}”`, detail: LONG_TEXT.slice(0, 400), initial: `${LONG_NAME}.docx` }),
};
for (const tab of visibleCategoryTabs()) {
  SCENARIOS[`settings-${tab.id}`] = () => openSettings({ category: tab.id });
}

/** Right-click at `fy` of the way down the window, with the outline's longest menu. */
function navMenu(fy: number): void {
  const menu = document.createElement('div');
  menu.className = 'pmd-nav-context-menu pmd-nav-pane-menu';
  const labels = [
    'Select 2 headings and contents', 'Cut 2 headings and contents', 'Copy 2 headings and contents', 'Delete 2 headings and contents', '-',
    'Alphabetize 2 headings', '-',
    'Create live view of heading', 'Create linked copy of heading', '-',
    ...[2, 3, 4].map((n) => `Expand selected headings to heading level ${n}`), '-',
    ...[1, 2, 3, 4].map((n) => `Show heading level ${n}`), '-',
    'Text size: bigger (now 110%)', 'Text size: smaller', 'Text size: reset to 100%', 'Nav pane settings\u2026',
  ];
  showNavContextMenu(
    menu,
    120,
    window.innerHeight * fy,
    labels.map((label) => (label === '-' ? { kind: 'separator' } : { kind: 'item', label, action: () => {} })),
  );
}

/** Menus and the search palette. These also run in a very short window
 *  (scripts/layout-check.cjs, size "short"). */
Object.assign(SCENARIOS, {
  'popup-search': () =>
    quickCardSearchUI.open({ view: null, paneEl: null, runCommand: () => {}, openFilePath: () => {}, initialQuery: 'se' }),
  'popup-nav-menu-top': () => navMenu(0.1),
  'popup-nav-menu-bottom': () => navMenu(0.9),
  'popup-ribbon-menu': () => {
    const anchor = document.createElement('button');
    anchor.style.cssText = `position:fixed;top:90px;left:${window.innerWidth - 60}px;width:50px;height:24px`;
    anchor.className = 'layout-harness-anchor';
    document.querySelector('.layout-harness-anchor')?.remove();
    document.body.appendChild(anchor);
    openDocMenu(
      anchor,
      null,
      ['Cleanup', 'Convert', 'Cites', 'Numbering'].map((title) => ({
        title,
        items: Array.from({ length: 5 }, (_, i) => ({ label: `${title}: a menu command ${i + 1}`, run: () => {} })),
      })),
    );
  },
});

function closeAll(): number {
  closeSettings();
  quickCardSearchUI.close();
  // Menus close on a press outside them.
  document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  for (let i = 0; i < 5; i++) {
    const open = openDialogs();
    if (!open.length) break;
    for (const el of open) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }
  // Anything still showing is removed outright so the next scenario starts
  // clean (hidden ones are reused, like Settings', so they stay).
  for (const el of document.querySelectorAll<HTMLElement>('[class*="-overlay"]')) {
    if (!el.hidden && getComputedStyle(el).display !== 'none') el.remove();
  }
  return openDialogs().length + openPopups().length;
}

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

/** Open a scenario, wait until a dialog is laid out, check it. */
async function run(name: string): Promise<{ dialogs: string[]; violations: Violation[] }> {
  const left = closeAll();
  if (left) throw new Error(`${left} dialog(s) still open before ${name}`);
  const open = SCENARIOS[name];
  if (!open) throw new Error(`no scenario ${name}`);
  // Menus open over a document (ribbon, status bar), not over the home screen.
  document.documentElement.classList.toggle('pmd-home-active', !name.startsWith('popup-'));
  for (const home of document.querySelectorAll<HTMLElement>('.pmd-home-screen')) {
    home.style.display = name.startsWith('popup-') ? 'none' : '';
  }
  open();
  const deadline = performance.now() + 5000;
  const shown = () => [...openDialogs(), ...openPopups()];
  while (!shown().length) {
    if (performance.now() > deadline) throw new Error(`${name}: no dialog opened`);
    await frame();
  }
  // Async sections (team sessions) and fonts settle, then two frames.
  await new Promise((r) => setTimeout(r, 300));
  await document.fonts.ready;
  await frame();
  await frame();
  const dialogs = openDialogs();
  const popups = openPopups();
  return {
    dialogs: [...dialogs, ...popups].map((d) => [...d.classList].join(' ')),
    violations: [...dialogs.flatMap(checkDialog), ...popups.flatMap(checkPopup)],
  };
}

declare global {
  interface Window {
    __layout: { scenarios: string[]; covered: typeof COVERED; run: typeof run; closeAll: typeof closeAll };
  }
}
window.__layout = { scenarios: Object.keys(SCENARIOS), covered: COVERED, run, closeAll };
document.body.dataset['ready'] = '1';
