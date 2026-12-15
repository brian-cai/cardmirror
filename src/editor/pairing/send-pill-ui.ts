/**
 * Send pill — a drop target that pushes a card to a paired machine.
 *
 * Drag any card (from the editor, the dropzone, or the receive pill) over
 * this pill and it EXPANDS to reveal your partners and groups; drop on one
 * to send. It registers a `DragSurface` with the shared drag controller
 * (same mechanism the dropzone uses); the controller calls our `absorb`
 * when a card is dropped on a target row. Group targets fan the card out
 * to every member.
 *
 * No expansion happens without an active drag — the pill is a small
 * button otherwise.
 */

import { promptSendCustom, promptSendSubject } from './send-custom-ui.js';
import { Fragment, Slice } from 'prosemirror-model';
import { flattenSelfRefsInSlice } from '../self-transclusion.js';
import type { EditorView } from 'prosemirror-view';
import {
  dragController,
  type DragItem,
  type DragSurface,
} from '../drag-controller.js';
import { deriveDropzoneLabel } from '../dropzone-store.js';
import { bundleSendItems, type CapturedItem } from './send-bundle.js';
import { schema, newHeadingId } from '../../schema/index.js';
import { settings, type PairingGroup } from '../settings.js';
import { showToast } from '../toast.js';
import { relayClient, sendOutcomeToast, type SendItem } from './relay-client.js';
import { collabEnabled } from '../collab/collab-gate.js';
import { offerSharingSetup, sharingReady } from './sharing-setup.js';
import { collabSettingsAvailable, collabSettingsButton, relaySwitchButton } from './collab-settings-button.js';
import {
  collabActiveInviteLink,
  collabActiveRole,
  collabActiveShareCode,
  collabActiveViewCode,
  collabActiveViewLink,
  collabInviter,
  collabSessionEnder,
  collabSessionLeaver,
  collabSessionStarter,
} from '../collab/collab-hooks.js';
import { promptForText } from '../text-prompt.js';
import { normalizePairingCode, looksLikePairingCode } from './pairing-ids.js';
import { recentSenders } from './inbox-store.js';
import { setIcon } from '../icons';
import { byFrequency, groupKey, sendScores } from './send-frequency.js';
import { sendViewTo } from './send-to-starred.js';
import { newContact, partnersElsewhere, partnersHere } from './contact-relays.js';
import { titleBarInset } from '../title-bar.js';

interface SendPillMountOptions {
  parent: HTMLElement;
  /** The focused document: a click-opened pill sends its card / selection
   *  to the person or group clicked (or picked from the search). */
  getFocusedView?: () => EditorView | null;
}

/** Where the recent-senders flyout's left edge goes, in window
 *  coordinates: at `wanted` (just right of the Send panel) when it fits,
 *  otherwise slid left so its right edge is `margin` inside the window —
 *  but never past the window's left edge. Its width is not changed. */
export function recentFlyoutLeft(wanted: number, width: number, windowWidth: number, margin = 8): number {
  const latest = windowWidth - margin - width;
  return Math.max(margin, Math.min(wanted, latest));
}

interface SendTarget {
  /** Recipient codes this row resolves to (one for a partner, many for a
   *  group). */
  codes: string[];
  /** Human label for the toast. */
  label: string;
  /** Group label stamped on the card, when this target is a group. */
  via?: string;
}

function pointInRect(r: { left: number; right: number; top: number; bottom: number }, x: number, y: number): boolean {
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

/** Bounding box that encloses both rects (and the gap between them). */
function unionRect(
  a: DOMRect,
  b: DOMRect,
): { left: number; right: number; top: number; bottom: number } {
  return {
    left: Math.min(a.left, b.left),
    right: Math.max(a.right, b.right),
    top: Math.min(a.top, b.top),
    bottom: Math.max(a.bottom, b.bottom),
  };
}

/** Person-plus glyph for the "add contact" action. */
const ADD_CONTACT_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="17" y1="11" x2="23" y2="11"/></svg>';

/** Clock-back glyph for the drag-mode "recent senders" zone. */
const RECENT_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>';

/** Two-people glyph for the per-contact "invite to collaborate" button. */
/** Eye glyph for the spectator ("view") actions. */
/** Door-with-arrow glyph: leave the session. */
const LEAVE_SESSION_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>';
/** Circled-cross glyph: end the session for everyone. */
const END_SESSION_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6"/><path d="M9 9l6 6"/></svg>';

const VIEW_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
/** Chain-link glyph for "Copy link" (the session's invite URL). */
const COPY_LINK_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
const COLLAB_INVITE_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>';

export { bundleSendItems };

/** Edge-band autoscroll: how far a scrollable list should move this
 *  frame for a pointer at `pointerY` over `rect`. Zero outside the top
 *  and bottom bands; inside a band the step grows linearly toward the
 *  edge (up to `maxStep` px), negative = scroll up. Pure, for tests. */
export function edgeAutoscrollStep(
  pointerY: number,
  rect: { top: number; bottom: number },
  band = AUTOSCROLL_BAND_PX,
  maxStep = AUTOSCROLL_MAX_STEP_PX,
): number {
  if (rect.bottom - rect.top <= band * 2) return 0; // too short to have distinct bands
  if (pointerY < rect.top || pointerY > rect.bottom) return 0;
  const fromTop = pointerY - rect.top;
  const fromBottom = rect.bottom - pointerY;
  if (fromTop < band) return -Math.ceil(((band - fromTop) / band) * maxStep);
  if (fromBottom < band) return Math.ceil(((band - fromBottom) / band) * maxStep);
  return 0;
}
const AUTOSCROLL_BAND_PX = 28;
const AUTOSCROLL_MAX_STEP_PX = 14;

export class SendPillController {
  private root!: HTMLDivElement;
  /** Drag autoscroll: the list under the pointer and the last pointer
   *  position, while the pointer sits in an edge band. The list is
   *  capped at 320px, so a long recipient list was unreachable past the
   *  first screenful during a drag — nothing scrolled (field report,
   *  2026-09-04). Driven from hitTest (every pointermove) and kept
   *  alive by a frame loop while the pointer rests in the band. */
  private autoscroll: { el: HTMLElement; x: number; y: number; timer: number | null } | null = null;
  private bar!: HTMLDivElement;
  private panel!: HTMLDivElement;
  private surface: DragSurface | null = null;
  private unregisterSurface: (() => void) | null = null;
  private unsubscribeSettings: (() => void) | null = null;
  private unsubscribeController: (() => void) | null = null;
  private expanded = false;
  /** Click-to-invite mode: the panel is open from a CLICK (not a drag), so
   *  each row shows a collaboration-invite button. A drag-to-send never
   *  reveals the buttons (the `pmd-send-invite-mode` class gates them). */
  private inviteMode = false;
  private onDocPointerDown: ((e: PointerEvent) => void) | null = null;
  /** Row element → resolved target, rebuilt with the partner/group list. */
  private targets = new Map<HTMLElement, SendTarget>();
  /** The always-rendered bottom actions row (click buttons / drag zones). */
  private addContactEl: HTMLButtonElement | null = null;
  private startSessionEl: HTMLButtonElement | null = null;
  /** "Copy edit link": the focused doc's session invite URL. Click-open
   *  only, and only while that doc has a live session (no drag-mode role). */
  private copyLinkEl: HTMLButtonElement | null = null;
  /** "Copy view code" / "Copy view link": the spectator twins. Same
   *  visibility rules; the link additionally needs the room's view pass. */
  private viewCodeEl: HTMLButtonElement | null = null;
  private viewLinkEl: HTMLButtonElement | null = null;
  /** The whole bottom area; `pmd-send-actions-live` while the 2×2 copy
   *  grid is showing — only then does Add contact move into the side
   *  column (icon-only, under the gear). Otherwise the row is the
   *  original three: Add contact · Start session · gear. */
  private actionsEl: HTMLElement | null = null;
  private sideEl: HTMLElement | null = null;
  /** The live session's exit column, between the copy grid and the
   *  gear: Leave over End. A host sees both; a guest or spectator has
   *  only one way out, so only Leave (which then fills the column). */
  private exitEl: HTMLElement | null = null;
  private leaveSessionEl: HTMLButtonElement | null = null;
  private endSessionEl: HTMLButtonElement | null = null;
  /** Drag-only recent-senders sub-list + its rows (subset of targets). */
  private recentSection: HTMLDivElement | null = null;
  private recentRows = new Set<HTMLElement>();
  /** Click-open search box (filters the rows; Enter sends to the top one). */
  private searchEl: HTMLInputElement | null = null;
  private getFocusedView: () => EditorView | null = () => null;
  /** Each row's subject pencil → its row. */
  private subjectPencils = new Map<HTMLElement, HTMLElement>();

  mount(opts: SendPillMountOptions): void {
    if (opts.getFocusedView) this.getFocusedView = opts.getFocusedView;
    this.root = document.createElement('div');
    this.root.className = 'pmd-pill pmd-send-pill';
    this.root.dataset['open'] = 'false';

    this.panel = document.createElement('div');
    this.panel.className = 'pmd-send-panel pmd-pill-popup';
    this.root.appendChild(this.panel);

    this.bar = document.createElement('div');
    this.bar.className = 'pmd-pill-bar pmd-send-bar';
    this.bar.title = 'Drag a card here to send it';
    const icon = document.createElement('span');
    icon.className = 'pmd-pill-icon';
    icon.setAttribute('aria-hidden', 'true');
    // Out-tray (the icon set's `upload`), paired with Receive's in-tray.
    setIcon(icon, 'upload');
    this.bar.appendChild(icon);
    const labelEl = document.createElement('span');
    labelEl.className = 'pmd-pill-label';
    labelEl.textContent = 'Send';
    this.bar.appendChild(labelEl);
    this.root.appendChild(this.bar);

    // Click-to-invite (collab sessions): the same partner/group rows,
    // but a click on one sends a session invite — starting a session on
    // the current doc first when none is active. Only offered while the
    // collab gate is open; otherwise the pill stays drag-only.
    this.bar.addEventListener('click', () => {
      if (!sharingReady()) {
        void offerSharingSetup('Sending');
        return;
      }
      if (this.inviteMode) this.collapse();
      else this.openInviteMode();
    });

    opts.parent.appendChild(this.root);

    this.surface = {
      hitTest: (clientX, clientY) => {
        if (!settings.get('pairingEnabled')) return null;
        // Active zone = just the bar when collapsed; once expanded, the
        // UNION of the bar and the (above, wider) panel so the pointer can
        // travel from the bar up into the partner list without falling into
        // the gap between them — which would otherwise collapse the pill.
        const barRect = this.bar.getBoundingClientRect();
        let inside = pointInRect(barRect, clientX, clientY);
        if (!inside && this.expanded) {
          inside = pointInRect(unionRect(barRect, this.panel.getBoundingClientRect()), clientX, clientY);
          // The recent-senders flyout hangs OFF the panel's right edge —
          // count it (and the gap to it) while it's shown, or crossing
          // into it would leave the surface and collapse the pill.
          if (!inside && this.recentSection && !this.recentSection.hidden) {
            inside = pointInRect(
              unionRect(this.panel.getBoundingClientRect(), this.recentSection.getBoundingClientRect()),
              clientX,
              clientY,
            );
          }
        }
        if (!inside) return null;
        this.updateAutoscroll(clientX, clientY);
        // Hovering the pill: it becomes the winning surface (dy 0). Once
        // expanded, resolve which target row the pointer is over.
        if (this.expanded) {
          // The pencil sits inside its row, so it is checked first.
          const pencil = this.subjectPencilAt(clientX, clientY);
          const pencilTarget = pencil ? this.targets.get(this.subjectPencils.get(pencil)!) : undefined;
          if (pencil && pencilTarget) {
            return {
              el: pencil,
              insertPos: 0,
              dy: 0,
              absorb: (items) => void this.sendItemsWithSubject(items, pencilTarget),
            };
          }
          const targetEl = this.targetRowAt(clientX, clientY);
          if (targetEl) {
            const target = this.targets.get(targetEl);
            if (target) {
              return {
                el: targetEl,
                insertPos: 0,
                dy: 0,
                absorb: (items) => this.sendItems(items, target),
              };
            }
          }
          // The actions row doubles as the drag zones (same footprints
          // as the click buttons). Send-by-code captures the slices at
          // drop time, THEN prompts — the doc can change while the
          // prompt is open.
          const underFlyout = this.overRecentFlyout(clientX, clientY);
          if (
            !underFlyout &&
            this.addContactEl &&
            pointInRect(this.addContactEl.getBoundingClientRect(), clientX, clientY)
          ) {
            return {
              el: this.addContactEl,
              insertPos: 0,
              dy: 0,
              absorb: (items) => {
                const captured = this.captureSendItems(items);
                if (captured.length > 0) void this.sendItemsByCode(captured);
              },
            };
          }
          if (
            this.startSessionEl &&
            !this.startSessionEl.classList.contains('pmd-send-action-collab-hidden') &&
            pointInRect(this.startSessionEl.getBoundingClientRect(), clientX, clientY)
          ) {
            // Hovering reveals the recent-senders list (handled in
            // highlight); dropping ON the zone itself is a no-op — the
            // drop belongs on one of the revealed rows.
            return { el: this.startSessionEl, insertPos: 0, dy: 0, absorb: () => {} };
          }
        }
        // Over the pill but not on a partner/group row (bar, gap, padding):
        // a no-op absorb so releasing here just closes the pill instead of
        // falling through to the controller's "insert into the doc" path.
        return { el: this.bar, insertPos: 0, dy: 0, absorb: () => {} };
      },
      highlight: (hit) => {
        if (hit === null) {
          this.collapse();
          return;
        }
        this.expand();
        this.clearRowHighlight();
        // Over a pencil: everything below treats it as its row (so the
        // row lights up and the flyout logic holds), and the pencil
        // itself lights up on top of that.
        const pencilRow = hit instanceof HTMLElement ? this.subjectPencils.get(hit) : undefined;
        const el = pencilRow ?? hit;
        if (pencilRow) (hit as HTMLElement).classList.add('pmd-send-target-subject-hot');
        // Sticky reveal: hovering the zone (or any flyout row) shows the
        // flyout; crossing bar/gap space on the way over KEEPS it shown
        // (the old hide-on-anything-else made it vanish the moment the
        // pointer left the button). It hides only when the drag settles
        // on a real other target — a partner/group row or the other
        // action zone — or when the pill collapses.
        const overRecent =
          el === this.startSessionEl || (el instanceof HTMLElement && this.recentRows.has(el));
        if (overRecent) this.setRecentVisible(true);
        else if (
          (el.classList.contains('pmd-send-target') && !this.recentRows.has(el)) ||
          el === this.addContactEl
        ) {
          this.setRecentVisible(false);
        }
        if (el.classList.contains('pmd-send-target')) {
          el.classList.add('pmd-send-target-hot');
          this.bar.classList.remove('pmd-send-bar-hot');
        } else if (el === this.addContactEl || el === this.startSessionEl) {
          el.classList.add('pmd-send-action-hot');
          this.bar.classList.remove('pmd-send-bar-hot');
        } else {
          this.bar.classList.add('pmd-send-bar-hot');
        }
      },
    };
    this.unregisterSurface = dragController.registerSurface(this.surface);

    // Tear down highlight + collapse when any drag ends (drop elsewhere,
    // cancel, etc.) — the controller doesn't clear surfaces itself.
    this.unsubscribeController = dragController.subscribe((event) => {
      if (event === 'end') this.collapse();
    });

    this.renderTargets();
    this.applyVisibility();
    this.unsubscribeSettings = settings.subscribe(() => {
      this.renderTargets();
      this.applyVisibility();
      this.applyClickAffordance();
    });
    this.applyClickAffordance();
  }

  /** Cursor + tooltip reflect whether clicking does anything. */
  private applyClickAffordance(): void {
    const ready = sharingReady();
    this.bar.classList.toggle('pmd-send-bar-clickable', true);
    const canInvite = collabEnabled() && collabInviter() !== null;
    this.bar.title = ready
      ? canInvite
        ? 'Drag a card here to send it · Click to search and send, or invite to collaborate'
        : 'Drag a card here to send it · Click to search and send'
      : 'Click to set up card sharing and co-editing';
  }

  /** Show only the rows whose name contains every word typed. */
  private applySearch(): void {
    const words = (this.searchEl?.value ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    for (const [row, target] of this.targets) {
      if (this.recentRows.has(row)) continue;
      const hay = target.label.toLowerCase();
      row.hidden = words.length > 0 && !words.every((w) => hay.includes(w));
    }
    // Section labels ("Groups", "To") only make sense on the full list.
    for (const el of this.panel.querySelectorAll<HTMLElement>('.pmd-send-section')) {
      el.hidden = words.length > 0;
    }
    this.scrollToBottom();
  }

  /** The list reads from the bottom: most-sent people and the search box
   *  sit next to the pill (the popup rises above it). The popup is one
   *  scrolling box, so a long list opened at its TOP — least-sent first,
   *  with the search box and the people you want scrolled out of sight.
   *  Pin it to the bottom on open and after each search. */
  private scrollToBottom(): void {
    const pin = (): void => {
      this.panel.scrollTop = this.panel.scrollHeight;
    };
    pin();
    requestAnimationFrame(pin); // again once the open state has laid out
  }

  /** Click-open send: the focused doc's card / selection to this row's
   *  person or group (the same path as Send to Recipient). */
  private sendFromRow(row: HTMLElement): void {
    const target = this.targets.get(row);
    if (!target) return;
    const view = this.getFocusedView();
    this.collapse();
    if (!view) {
      showToast('Open a document and put the cursor in a card to send it');
      return;
    }
    void sendViewTo(view, { codes: target.codes, label: target.label, via: target.via });
  }

  private openInviteMode(): void {
    this.inviteMode = true;
    if (this.searchEl) this.searchEl.value = '';
    this.applySearch();
    this.expand();
    queueMicrotask(() => this.searchEl?.focus());
    this.applyDragZoneLabels(false);
    // Reveals the per-row collaboration-invite buttons (CSS-gated on this
    // class), so they appear only on a click-open, never mid-drag.
    this.root.classList.add('pmd-send-invite-mode');
    // Outside click closes (capture so editor clicks count too).
    this.onDocPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && this.root.contains(e.target)) return;
      this.collapse();
    };
    document.addEventListener('pointerdown', this.onDocPointerDown, true);
  }

  unmount(): void {
    this.unregisterSurface?.();
    this.unsubscribeSettings?.();
    this.unsubscribeController?.();
    this.root.remove();
  }

  /** Always shown where sharing can exist (see sharing-setup.ts); before
   *  it's set up, a click offers setup. */
  private applyVisibility(): void {
    this.root.hidden = !collabEnabled();
  }

  /** Rebuild the partner + group drop rows from settings. */
  private renderTargets(): void {
    this.panel.innerHTML = '';
    this.targets.clear();
    this.recentRows.clear();
    this.subjectPencils.clear();


    // Click-open search (CSS hides it during a drag, when typing can't
    // happen anyway): filters the rows; Enter sends to the one nearest it. It sits
    // at the BOTTOM, just above the actions row, so it stays put while
    // the list above it shrinks and grows.
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'pmd-send-search';
    search.placeholder = 'Search people and groups…';
    search.setAttribute('aria-label', 'Search people and groups');
    search.spellcheck = false;
    search.addEventListener('input', () => this.applySearch());
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        // The match nearest the box (the list reads upward from it, most
        // sent last), so Enter picks what's right above the cursor.
        const nearest = [...this.targets.keys()].filter((r) => !this.recentRows.has(r) && !r.hidden).pop();
        if (nearest) this.sendFromRow(nearest);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.collapse();
      }
    });
    this.searchEl = search;

    // Hidden recipients stay OUT of the pill (that is what hiding is)
    // but remain reachable elsewhere: group sends still fan out to
    // them, and a hidden starred partner keeps its quick-send
    // shortcut — hiding is about pill clutter, not reachability.
    // Only the contacts on the relay cards go through now (contact-relays.ts).
    const everyone = settings.get('pairingPartners').filter((p) => p.code);
    const allPartners = partnersHere(everyone);
    // Most-sent-to LAST (send-frequency.ts): the pill opens upward from its
    // search box, so the people you send to most sit nearest it. Ties keep
    // the saved order.
    const score = sendScores();
    const last = { mostLast: true };
    const partners = byFrequency(allPartners.filter((p) => !p.hidden), (p) => normalizePairingCode(p.code), score, last);
    const groups = byFrequency(
      settings
        .get('pairingGroups')
        .filter((g) => g.memberCodes.some((c) => allPartners.some((p) => p.code === c))),
      (g) => groupKey(g.label),
      score,
      last,
    );

    if (partners.length === 0 && groups.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'pmd-send-empty';
      hint.textContent = 'Add a recipient in Settings → Collaboration.';
      this.panel.appendChild(hint);
    }
    const elsewhere = partnersElsewhere(everyone);
    if (elsewhere > 0) {
      const note = document.createElement('div');
      note.className = 'pmd-send-empty pmd-send-elsewhere';
      note.textContent = `${elsewhere} contact${elsewhere === 1 ? ' is' : 's are'} on other relays. Switch relays to send to them.`;
      this.panel.appendChild(note);
    }

    // People first, GROUPS LAST: the list reads upward from the search box,
    // and groups (a whole team) are what most sends go to — they sat at the
    // far top, a scroll away from the box the pill opens at.
    if (partners.length > 0) {
      this.panel.appendChild(this.sectionLabel('To'));
      for (const p of partners) {
        const row = this.targetRow(p.name || p.code, [p.code], p.name || p.code);
        this.addInviteButton(row);
        this.panel.appendChild(row);
      }
    }
    if (groups.length > 0) {
      this.panel.appendChild(this.sectionLabel('Groups'));
      for (const g of groups) {
        const row = this.groupRow(g, allPartners);
        this.addInviteButton(row);
        this.panel.appendChild(row);
      }
    }

    // Recent-senders FLYOUT for the drag flow: a separate area to the
    // RIGHT of the panel, revealed while the drag hovers its zone.
    // Lives on the root, not in the panel — the panel is a scroll
    // container and would clip an absolutely-positioned child. Rows
    // are ordinary drop targets.
    this.recentSection?.remove();
    this.recentSection = document.createElement('div');
    this.recentSection.className = 'pmd-send-recent-flyout';
    this.recentSection.hidden = true;
    const blocked = new Set(
      settings.get('pairingBlockedCodes').map((c) => normalizePairingCode(c)),
    );
    for (const r of recentSenders()) {
      const code = normalizePairingCode(r.code);
      if (!code || blocked.has(code)) continue;
      const known = everyone.find((p) => normalizePairingCode(p.code) === code);
      const label = known?.name?.trim() || (r.name || '').trim() || `…${code.slice(-6)}`;
      const row = this.targetRow(label, [r.code], label);
      row.classList.add('pmd-send-recent-row');
      this.recentRows.add(row);
      this.recentSection.appendChild(row);
    }
    this.root.appendChild(this.recentSection);

    // The actions area — the pill's own bottom, in BOTH modes. On a
    // click-open it is a 2×2 grid of session actions (Start session /
    // Copy edit code · Copy edit link / Copy view code · Copy view link)
    // with a side column holding the settings gear over an icon-only Add
    // contact. During a drag only two footprints remain and become drop
    // zones (send by code on the left, recent senders on the right); the
    // CSS reflows to that two-zone row so the drag modality keeps its
    // old shape.
    const actions = document.createElement('div');
    actions.className = 'pmd-send-actions';
    this.actionsEl = actions;
    const grid = document.createElement('div');
    grid.className = 'pmd-send-actions-grid';
    const side = document.createElement('div');
    side.className = 'pmd-send-actions-side';
    this.sideEl = side;
    const copyTo = (text: string | null, okMsg: string, failMsg: string): void => {
      if (text === null) return;
      void navigator.clipboard?.writeText(text).then(
        () => showToast(okMsg),
        () => showToast(failMsg),
      );
    };
    const canInvite = collabEnabled() && collabSessionStarter() !== null;
    this.startSessionEl = this.actionButton(
      COLLAB_INVITE_ICON,
      'Start session',
      'Start a collaboration session on this document',
      () => {
        this.collapse();
        // Decided at CLICK time, matching whatever the label showed:
        // a live session on the focused doc means the useful action is
        // handing out its code, not a "this doc is already in a
        // session" dead end.
        const live = collabActiveShareCode();
        if (live !== null) {
          copyTo(live, 'Edit code copied — paste it to a teammate', 'Could not copy the edit code');
          return;
        }
        collabSessionStarter()?.();
      },
    );
    this.startSessionEl.classList.toggle('pmd-send-action-collab-hidden', !canInvite);
    grid.appendChild(this.startSessionEl);
    // The three copy actions exist only while the focused doc has a live
    // session, and only on a click-open (`pmd-send-action-link` hides
    // them in drag mode, like the gear) so a drag never sees them as
    // zones. Edit = co-editing seat; view = spectator (sees every edit
    // live, cannot change anything).
    this.copyLinkEl = this.actionButton(COPY_LINK_ICON, 'Copy edit link', 'Copy this session’s invite link (co-editing)', () => {
      this.collapse();
      copyTo(collabActiveInviteLink(), 'Edit link copied — whoever opens it co-edits', 'Could not copy the edit link');
    });
    this.copyLinkEl.classList.add('pmd-send-action-link');
    grid.appendChild(this.copyLinkEl);
    this.viewCodeEl = this.actionButton(VIEW_ICON, 'Copy view code', 'Copy this session’s view code (watch only, no editing)', () => {
      this.collapse();
      copyTo(collabActiveViewCode(), 'View code copied — whoever joins with it watches, without editing', 'Could not copy the view code');
    });
    this.viewCodeEl.classList.add('pmd-send-action-link');
    grid.appendChild(this.viewCodeEl);
    this.viewLinkEl = this.actionButton(COPY_LINK_ICON, 'Copy view link', 'Copy this session’s view link (watch only, no editing)', () => {
      this.collapse();
      copyTo(collabActiveViewLink(), 'View link copied — whoever opens it watches, without editing', 'Could not copy the view link');
    });
    this.viewLinkEl.classList.add('pmd-send-action-link');
    grid.appendChild(this.viewLinkEl);
    actions.appendChild(grid);
    // Exit column: the only ways out of a session were commands. Leave
    // sits beside Copy edit link, End beside Copy view link. Both run the
    // existing flows (each asks before doing anything). Like the gear they
    // are click-open only: a drag's row is drop zones.
    const exit = document.createElement('div');
    exit.className = 'pmd-send-actions-exit';
    this.exitEl = exit;
    this.leaveSessionEl = this.exitButton(LEAVE_SESSION_ICON, 'pmd-send-exit-leave', () => {
      this.collapse();
      collabSessionLeaver()?.();
    });
    this.endSessionEl = this.exitButton(END_SESSION_ICON, 'pmd-send-exit-end', () => {
      this.collapse();
      collabSessionEnder()?.();
    });
    exit.append(this.leaveSessionEl, this.endSessionEl);
    actions.appendChild(exit);
    // Side column: the gear (click-open only; CSS hides it while the row
    // is a drag's drop zones) over Add contact, which is icon-only on a
    // click-open (glyph + tooltip say enough) and the labelled "Send by
    // code" zone during a drag.
    if (collabSettingsAvailable()) {
      const relay = relaySwitchButton('pmd-send-action');
      if (relay) side.appendChild(relay);
      side.appendChild(collabSettingsButton('pmd-send-action', () => this.collapse()));
    }
    this.addContactEl = this.actionButton(
      ADD_CONTACT_ICON,
      'Add contact',
      'Add a contact by send code',
      () => {
        this.collapse();
        void this.addContactFlow();
      },
    );
    this.addContactEl.classList.add('pmd-send-action-contact');
    side.appendChild(this.addContactEl);
    actions.appendChild(side);
    this.refreshSessionAction();
    // The team-list line (team-directory-ui.ts fills it) sits right above
    // the search box, where the pill opens: visible without scrolling up.
    const offer = document.createElement('div');
    offer.id = 'team-directory-offer';
    offer.className = 'pmd-send-offer';
    offer.hidden = true;
    this.panel.appendChild(offer);
    // Opening Send also asks the team list what changed (a teammate's new
    // name shows here at once; at most every 5 s).
    void import('../collab/team-directory-ui.js')
      .then((m) => {
        m.renderOffer();
        void m.refreshTeamDirectoryNow(true);
      })
      .catch(() => {});
    this.panel.appendChild(search);
    this.panel.appendChild(actions);
  }

  /** Label the session action for the CURRENT focus: "Copy session
   *  code" when the focused doc has a live session, "Start session"
   *  otherwise. Called at build, click-open, and drag-end — the only
   *  moments the button is (about to be) visible. */
  private refreshSessionAction(): void {
    if (!this.startSessionEl) return;
    const live = collabActiveShareCode() !== null;
    (this.startSessionEl.lastChild as HTMLElement).textContent = live
      ? 'Copy edit code'
      : 'Start session';
    this.startSessionEl.title = live
      ? 'Copy this session’s edit code for a teammate to join and co-edit'
      : 'Start a collaboration session on this document';
    this.copyLinkEl?.classList.toggle('pmd-send-action-collab-hidden', collabActiveInviteLink() === null);
    this.viewCodeEl?.classList.toggle('pmd-send-action-collab-hidden', collabActiveViewCode() === null);
    this.viewLinkEl?.classList.toggle('pmd-send-action-collab-hidden', collabActiveViewLink() === null);
    // Exit buttons follow the focused doc's role. Only a host can end a
    // session for everyone, and only a host has a "leave" that differs
    // from ending it; everyone else gets the one button.
    const role = live ? collabActiveRole() : null;
    const canExit = role !== null && collabSessionEnder() !== null && collabSessionLeaver() !== null;
    this.exitEl?.classList.toggle('pmd-send-action-collab-hidden', !canExit);
    this.endSessionEl?.classList.toggle('pmd-send-action-collab-hidden', role !== 'host');
    if (this.leaveSessionEl) {
      const label =
        role === 'host'
          ? 'Leave the session (it keeps running for the others)'
          : role === 'spectator'
            ? 'Stop watching this session'
            : 'Leave the session';
      this.leaveSessionEl.title = label;
      this.leaveSessionEl.setAttribute('aria-label', label);
    }
    // With a live session the copy grid takes the room, so Add contact
    // shrinks to its glyph under the gear. Without one the row is exactly
    // what it was before spectators: Add contact · Start session · gear
    // (field finds 2026-10-24: the stacked column first stretched Start
    // session, then halved it).
    this.actionsEl?.classList.toggle('pmd-send-actions-live', live);
    if (this.actionsEl && this.sideEl && this.addContactEl) {
      if (live) {
        if (this.addContactEl.parentElement !== this.sideEl) this.sideEl.appendChild(this.addContactEl);
      } else if (this.addContactEl.parentElement !== this.actionsEl || this.actionsEl.firstChild !== this.addContactEl) {
        this.actionsEl.insertBefore(this.addContactEl, this.actionsEl.firstChild);
      }
    }
  }

  /** A small icon-only button in the exit column (square, like the
   *  gear; `pmd-pill-settings` gives it that shape and hides it during a
   *  drag). */
  private exitButton(iconSvg: string, className: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pmd-send-action pmd-pill-settings pmd-send-exit ${className}`;
    const icon = document.createElement('span');
    icon.className = 'pmd-send-action-icon';
    icon.innerHTML = iconSvg;
    btn.appendChild(icon);
    if (className === 'pmd-send-exit-end') {
      btn.title = 'End the session for everyone';
      btn.setAttribute('aria-label', 'End the session for everyone');
    }
    btn.addEventListener('click', (e) => {
      if (!this.inviteMode) return;
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  /** One action-row entry: icon + label. Click behavior is live only in
   *  invite mode (the drag flow reuses the same element as a zone). */
  private actionButton(
    iconSvg: string,
    label: string,
    title: string,
    onClick: () => void,
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pmd-send-action';
    btn.title = title;
    const icon = document.createElement('span');
    icon.className = 'pmd-send-action-icon';
    icon.innerHTML = iconSvg;
    btn.appendChild(icon);
    const text = document.createElement('span');
    text.textContent = label;
    btn.appendChild(text);
    btn.addEventListener('click', (e) => {
      if (!this.inviteMode) return; // drag mode: the element is a drop zone
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  /** Click-mode Add contact: ask for a pairing code, then a name
   *  (pre-filled from the recent-senders ledger when the code has
   *  shared with us before), and append to the BOTTOM of the saved
   *  recipients. */
  private async addContactFlow(): Promise<void> {
    const raw = await promptForText({
      message: 'Add a contact',
      detail: 'Paste the send code they shared with you (cmk1.…).',
      placeholder: 'cmk1.…',
    });
    if (raw == null) return;
    const code = normalizePairingCode(raw);
    if (!looksLikePairingCode(code)) {
      showToast('That does not look like a send code');
      return;
    }
    const cur = settings.get('pairingPartners');
    if (cur.some((p) => normalizePairingCode(p.code) === code)) {
      showToast('Already in your recipients');
      return;
    }
    // Name them now (same flow as the settings Recent-senders Add…):
    // pre-filled from the ledger when they've shared with us before.
    // Cancel aborts the whole add; an emptied field adds them unnamed.
    const known = recentSenders().find((r) => normalizePairingCode(r.code) === code);
    const nameFor = await promptForText({
      message: 'Name this contact',
      detail: 'Shown in the Send pill and on cards you receive from them.',
      initial: (known?.name || '').trim(),
      placeholder: 'Name',
      okLabel: 'Add',
    });
    if (nameFor == null) return;
    const name = nameFor.trim();
    settings.set('pairingPartners', [...cur, newContact(code, name)]);
    showToast(`Added ${name || `…${code.slice(-6)}`} to recipients`);
  }

  /** Drag-drop on "Send custom": capture the slices FIRST (the doc can
   *  change while the dialog is open), then ask who and with what
   *  subject (send-custom-ui.ts) and send. A pasted code is a one-off:
   *  no contact is saved. One subject covers the whole send, so it goes
   *  on every item when the send could not be bundled into one. */
  private async sendItemsByCode(items: SendItem[]): Promise<void> {
    const choice = await promptSendCustom(items);
    if (!choice) return;
    let ok = 0;
    let fail = 0;
    let authFail = 0;
    for (const si of items) {
      const res = await relayClient.send(choice.codes, si, choice.subject ? { subject: choice.subject } : undefined);
      ok += res.ok;
      fail += res.fail;
      authFail += res.authFail;
    }
    showToast(sendOutcomeToast(choice.toastLabel, { ok, fail, authFail }));
  }

  /** Append the per-contact "Invite" button. Hidden by CSS until the pill
   *  is opened by a click (invite mode). It opens a small menu, Invite to
   *  edit / Invite to watch, each saying what the other person can do;
   *  choosing one starts a session on the current doc (if none) and invites
   *  that recipient/group. One wide labeled button, not two 24px icons:
   *  people missed the icons or couldn't tell them apart in a round. */
  private addInviteButton(row: HTMLElement): void {
    const target = this.targets.get(row);
    if (!target) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pmd-send-invite-btn';
    btn.title = `Invite ${target.label} to a session on this document`;
    btn.setAttribute('aria-label', `Invite ${target.label}`);
    btn.setAttribute('aria-haspopup', 'menu');
    btn.innerHTML = COLLAB_INVITE_ICON + '<span>Invite</span><span class="pmd-send-invite-caret" aria-hidden="true">\u25be</span>';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleInviteMenu(btn, target);
    });
    row.appendChild(btn);
  }

  private inviteMenu: HTMLElement | null = null;
  private inviteMenuKey: ((e: KeyboardEvent) => void) | null = null;

  private closeInviteMenu(): void {
    this.inviteMenu?.remove();
    this.inviteMenu = null;
    if (this.inviteMenuKey) document.removeEventListener('keydown', this.inviteMenuKey, true);
    this.inviteMenuKey = null;
  }

  /** The Invite menu beside a row's button. Mounted inside the pill root
   *  so the pill's outside-click close leaves it alone. */
  private toggleInviteMenu(anchor: HTMLElement, target: SendTarget): void {
    const reopen = this.inviteMenu?.dataset['for'] !== target.label;
    this.closeInviteMenu();
    if (!reopen) return;
    const menu = document.createElement('div');
    menu.className = 'pmd-send-invite-menu';
    menu.dataset['for'] = target.label;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', `Invite ${target.label}`);
    const head = document.createElement('div');
    head.className = 'pmd-send-invite-menu-head';
    head.textContent = `Invite ${target.label}`;
    menu.appendChild(head);
    const items: HTMLButtonElement[] = [];
    const add = (icon: string, label: string, detail: string, mode: 'edit' | 'view'): void => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pmd-send-invite-menu-item';
      b.setAttribute('role', 'menuitem');
      b.dataset['mode'] = mode;
      b.innerHTML = `<span class="pmd-send-invite-menu-icon" aria-hidden="true">${icon}</span>`;
      const text = document.createElement('span');
      text.className = 'pmd-send-invite-menu-text';
      const l = document.createElement('span');
      l.className = 'pmd-send-invite-menu-label';
      l.textContent = label;
      const d = document.createElement('span');
      d.className = 'pmd-send-invite-menu-detail';
      d.textContent = detail;
      text.append(l, d);
      b.appendChild(text);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closeInviteMenu();
        this.collapse();
        collabInviter()?.({ codes: target.codes, label: target.label, via: target.via, mode });
      });
      items.push(b);
      menu.appendChild(b);
    };
    add(COLLAB_INVITE_ICON, 'Invite to edit', 'They edit this document with you, live', 'edit');
    add(VIEW_ICON, 'Invite to watch', 'They see every change live but can\u2019t edit', 'view');
    menu.addEventListener('click', (e) => e.stopPropagation());
    this.root.appendChild(menu);
    // Beside the button: to its right when there's room, else to its left;
    // bottom-aligned with it, kept on screen.
    const r = anchor.getBoundingClientRect();
    const w = menu.offsetWidth || 240;
    const h = menu.offsetHeight || 120;
    const left = r.right + 6 + w <= window.innerWidth - 8 ? r.right + 6 : Math.max(8, r.left - 6 - w);
    const top = Math.max(titleBarInset() + 8, Math.min(r.bottom - h, window.innerHeight - h - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    this.inviteMenu = menu;
    this.inviteMenuKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        this.closeInviteMenu();
        anchor.focus();
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        const n = items.length;
        items[(i + (ev.key === 'ArrowDown' ? 1 : n - 1) + n) % n]?.focus();
      }
    };
    document.addEventListener('keydown', this.inviteMenuKey, true);
    items[0]?.focus();
  }

  private sectionLabel(text: string): HTMLElement {
    const el = document.createElement('div');
    el.className = 'pmd-send-section';
    el.textContent = text;
    return el;
  }

  private groupRow(
    group: PairingGroup,
    partners: { code: string; name: string }[],
  ): HTMLElement {
    const codes = group.memberCodes.filter((c) => partners.some((p) => p.code === c));
    const row = this.targetRow(group.label || 'Group', codes, group.label || 'Group', group.label);
    const count = document.createElement('span');
    count.className = 'pmd-send-target-count';
    count.textContent = `${codes.length}`;
    count.title = `${codes.length} recipient${codes.length === 1 ? '' : 's'}`;
    row.appendChild(count);
    row.classList.add('pmd-send-target-group');
    return row;
  }

  private targetRow(label: string, codes: string[], toastLabel: string, via?: string): HTMLElement {
    const row = document.createElement('div');
    row.className = 'pmd-send-target';
    const name = document.createElement('span');
    name.className = 'pmd-send-target-name';
    name.textContent = label;
    name.title = label;
    row.appendChild(name);
    // Pencil — shown only while a card is being dragged over the pill
    // (CSS). Dropping ON it sends to this row's recipients like a drop
    // on the row, but asks for a subject first. Pushed to the row's far
    // end, after whatever a group or click-mode adds.
    const pencil = document.createElement('span');
    pencil.className = 'pmd-send-target-subject';
    pencil.title = 'Drop here to add a subject before sending';
    pencil.setAttribute('aria-hidden', 'true');
    setIcon(pencil, 'edit');
    row.appendChild(pencil);
    this.subjectPencils.set(pencil, row);
    this.targets.set(row, { codes, label: toastLabel, via });
    // Click-open mode: clicking the row sends (its invite button, which
    // stops propagation, still invites).
    row.addEventListener('click', () => {
      // A click beside an open Invite menu just closes it.
      if (this.inviteMenu) {
        this.closeInviteMenu();
        return;
      }
      if (this.inviteMode && !this.recentRows.has(row)) this.sendFromRow(row);
    });
    return row;
  }

  /** The pencil under the pointer, if any (same top-layer rule as rows). */
  private subjectPencilAt(x: number, y: number): HTMLElement | null {
    const inFlyout = this.overRecentFlyout(x, y);
    for (const [pencil, row] of this.subjectPencils) {
      if (inFlyout !== this.recentRows.has(row)) continue;
      if (pointInRect(pencil.getBoundingClientRect(), x, y)) return pencil;
    }
    return null;
  }

  /** A drop on a row's pencil: capture the slices FIRST (the doc can
   *  change while the dialog is open), ask for the subject, then send
   *  exactly as a drop on the row would. Cancel sends nothing. */
  private async sendItemsWithSubject(items: DragItem[], target: SendTarget): Promise<void> {
    if (target.codes.length === 0) {
      showToast('That group has no recipients yet');
      return;
    }
    const sendItems = this.captureSendItems(items);
    if (sendItems.length === 0) return;
    const subject = await promptSendSubject(sendItems, { label: target.label, via: target.via });
    if (subject === null) return;
    let ok = 0;
    let fail = 0;
    let authFail = 0;
    for (const si of sendItems) {
      const res = await relayClient.send(target.codes, si, { via: target.via, ...(subject ? { subject } : {}) });
      ok += res.ok;
      fail += res.fail;
      authFail += res.authFail;
    }
    showToast(sendOutcomeToast(target.label, { ok, fail, authFail }));
  }

  /** Whether the pointer is over the recent-senders flyout. The flyout
   *  is drawn ABOVE the panel where the two overlap (a narrow window),
   *  so there it — not the panel row or zone underneath — is what the
   *  pointer is on. */
  private overRecentFlyout(x: number, y: number): boolean {
    return (
      !!this.recentSection &&
      !this.recentSection.hidden &&
      pointInRect(this.recentSection.getBoundingClientRect(), x, y)
    );
  }

  private targetRowAt(x: number, y: number): HTMLElement | null {
    const inFlyout = this.overRecentFlyout(x, y);
    for (const el of this.targets.keys()) {
      // What is on top wins: over the flyout only its rows count.
      if (inFlyout !== this.recentRows.has(el)) continue;
      if (pointInRect(el.getBoundingClientRect(), x, y)) return el;
    }
    return null;
  }

  private clearRowHighlight(): void {
    this.bar.classList.remove('pmd-send-bar-hot');
    for (const el of this.targets.keys()) el.classList.remove('pmd-send-target-hot');
    for (const pencil of this.subjectPencils.keys()) pencil.classList.remove('pmd-send-target-subject-hot');
    this.addContactEl?.classList.remove('pmd-send-action-hot');
    this.startSessionEl?.classList.remove('pmd-send-action-hot');
  }

  private setRecentVisible(visible: boolean): void {
    if (!this.recentSection) return;
    if (visible && this.recentSection.hidden) {
      // Anchor to the panel's live geometry: right edge + a small gap,
      // bottoms aligned. Coordinates are relative to the flyout's
      // containing block — the tray (pills are static inside it) or,
      // in the home dock, the pill root itself.
      const baseRect = (
        (this.recentSection.offsetParent as HTMLElement | null) ?? this.root
      ).getBoundingClientRect();
      const panelRect = this.panel.getBoundingClientRect();
      this.recentSection.style.left = `${panelRect.right - baseRect.left + 6}px`;
      this.recentSection.style.bottom = `${baseRect.bottom - panelRect.bottom}px`;
      // Shown before measuring: a hidden element has no width.
      this.recentSection.hidden = false;
      // In a narrow window "beside the panel" is past the window's edge.
      // The flyout is its own surface (and draws above the panel), so
      // rather than squeeze it, slide it back over the panel until it
      // fits — keeping its width.
      this.recentSection.style.left = `${recentFlyoutLeft(
        panelRect.right + 6,
        this.recentSection.getBoundingClientRect().width,
        window.innerWidth,
      ) - baseRect.left}px`;
    }
    this.recentSection.hidden = !visible;
  }

  /** In drag mode the two action footprints change meaning: the left
   *  zone sends by code, the right reveals recent senders. Swap their
   *  labels/tooltips while a drag is live so the zone says what a drop
   *  does. */
  private applyDragZoneLabels(drag: boolean): void {
    if (this.addContactEl) {
      (this.addContactEl.lastChild as HTMLElement).textContent = drag ? 'Send custom' : 'Add contact';
      this.addContactEl.title = drag
        ? 'Drop here to choose recipients, add a subject, or send by send code'
        : 'Add a contact by send code';
    }
    if (this.startSessionEl) {
      if (drag) {
        (this.startSessionEl.lastChild as HTMLElement).textContent = 'Recent senders';
        this.startSessionEl.title = 'Hover to pick someone who recently sent to you';
      } else {
        // Restore the session-aware label, not a hardcoded one.
        this.refreshSessionAction();
      }
      const icon = this.startSessionEl.firstChild as HTMLElement;
      icon.innerHTML = drag ? RECENT_ICON : COLLAB_INVITE_ICON;
    }
  }

  /** Start, retarget, or stop the edge-band autoscroll for the pointer
   *  at (x, y): the recent-senders flyout when the pointer is over it,
   *  else the panel. Called from hitTest; the frame loop re-runs the
   *  controller's hit test after every step so the highlighted row
   *  follows the content moving under a stationary pointer. */
  private updateAutoscroll(x: number, y: number): void {
    if (!this.expanded) {
      this.stopAutoscroll();
      return;
    }
    let el: HTMLElement | null = null;
    if (this.recentSection && !this.recentSection.hidden && pointInRect(this.recentSection.getBoundingClientRect(), x, y)) {
      el = this.recentSection;
    } else if (pointInRect(this.panel.getBoundingClientRect(), x, y)) {
      el = this.panel;
    }
    if (!el || edgeAutoscrollStep(y, el.getBoundingClientRect()) === 0) {
      this.stopAutoscroll();
      return;
    }
    if (this.autoscroll && this.autoscroll.el === el) {
      this.autoscroll.x = x;
      this.autoscroll.y = y;
      return;
    }
    this.stopAutoscroll();
    this.autoscroll = { el, x, y, timer: null };
    this.scheduleAutoscrollFrame();
  }

  private scheduleAutoscrollFrame(): void {
    const state = this.autoscroll;
    if (!state) return;
    const raf: (cb: () => void) => number =
      typeof requestAnimationFrame === 'function'
        ? (cb) => requestAnimationFrame(cb)
        : (cb) => setTimeout(cb, 16) as unknown as number;
    state.timer = raf(() => {
      state.timer = null;
      if (this.autoscroll !== state || !this.expanded) return;
      const step = edgeAutoscrollStep(state.y, state.el.getBoundingClientRect());
      const before = state.el.scrollTop;
      const max = Math.max(0, state.el.scrollHeight - state.el.clientHeight);
      const next = Math.min(max, Math.max(0, before + step));
      if (step === 0 || next === before) {
        this.stopAutoscroll();
        return;
      }
      state.el.scrollTop = next;
      // Content moved under a resting pointer: re-resolve the hovered row.
      dragController.dispatchHit(state.x, state.y);
      if (this.autoscroll === state) this.scheduleAutoscrollFrame();
    });
  }

  private stopAutoscroll(): void {
    const state = this.autoscroll;
    if (!state) return;
    this.autoscroll = null;
    if (state.timer !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.timer);
      clearTimeout(state.timer);
    }
  }

  private expand(): void {
    if (this.expanded) return;
    this.expanded = true;
    this.root.dataset['open'] = 'true';
    this.scrollToBottom();
    // Expanded by a drag (not a click): the actions row is in zone mode.
    if (!this.inviteMode) this.applyDragZoneLabels(true);
  }

  private collapse(): void {
    this.closeInviteMenu();
    if (this.inviteMode) {
      this.inviteMode = false;
      this.root.classList.remove('pmd-send-invite-mode');
      if (this.onDocPointerDown) {
        document.removeEventListener('pointerdown', this.onDocPointerDown, true);
        this.onDocPointerDown = null;
      }
    }
    if (!this.expanded) {
      this.clearRowHighlight();
      return;
    }
    this.expanded = false;
    this.root.dataset['open'] = 'false';
    this.stopAutoscroll();
    this.clearRowHighlight();
    this.setRecentVisible(false);
    this.applyDragZoneLabels(false);
  }

  /** Resolve dragged items to wire-ready SendItems NOW (positions go
   *  stale the moment the drag session ends or the doc changes). A
   *  multi-item drag BUNDLES into one SendItem — see bundleSendItems. */
  private captureSendItems(items: DragItem[]): SendItem[] {
    const session = dragController.getSession();
    if (!session) return [];
    const srcView: EditorView = session.view;
    const captured: CapturedItem[] = [];
    for (const item of items) {
      let slice: Slice;
      try {
        // A live view can't travel to another machine: materialize it
        // against the source doc while we have it (a prebuilt slice — a
        // received card dragged onward — was materialized by its sender).
        slice =
          item.prebuilt ??
          flattenSelfRefsInSlice(srcView.state.doc.slice(item.from, item.to), srcView.state.doc, newHeadingId);
      } catch {
        continue;
      }
      const type = item.type || slice.content.firstChild?.type.name || 'text';
      const label = item.label || deriveDropzoneLabel(slice, type);
      captured.push({ slice, type, label });
    }
    return bundleSendItems(captured);
  }

  /** Resolve each dragged item to a SendItem and push to the target. */
  private async sendItems(items: DragItem[], target: SendTarget): Promise<void> {
    if (target.codes.length === 0) {
      showToast('That group has no recipients yet');
      return;
    }
    const sendItems = this.captureSendItems(items);
    if (sendItems.length === 0) return;

    let ok = 0;
    let fail = 0;
    let authFail = 0;
    for (const si of sendItems) {
      const res = await relayClient.send(target.codes, si, { via: target.via });
      ok += res.ok;
      fail += res.fail;
      authFail += res.authFail;
    }
    showToast(sendOutcomeToast(target.label, { ok, fail, authFail }));
  }
}
