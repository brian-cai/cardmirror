/**
 * Keep the reader's place when a partner moves cards.
 *
 * A partner's drag reaches this peer as "these blocks went, those blocks
 * came". The binding puts the caret back on the same character, but nothing
 * moved the VIEW with it: with the caret's card (or the section around it)
 * re-inserted elsewhere, the screen stayed at the old scroll offset, showing
 * unrelated cards, with the caret thousands of pixels away. The browser's own
 * scroll anchoring can't help: it follows a DOM element, and the moved
 * blocks get new ones.
 *
 * So: note where the caret sits on screen, apply the update, and scroll so it
 * sits there again. When the caret is off screen (reading elsewhere), the
 * block in the middle of the view is held instead, found again by heading
 * id; the view is never pulled to a caret the user had scrolled away from.
 *
 * The first correction is synchronous, so no displaced frame is painted.
 * Later frames refine it: off-screen cards have placeholder heights
 * (`content-visibility: auto`) until they come into view.
 */
import type { EditorState, Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import type { Mappable } from 'prosemirror-transform';
import { HEADING_TYPE_NAMES } from '../schema/ids.js';
import { dragController } from './drag-controller.js';
import { nearestScroller } from './precise-scroll.js';
import { readerViewActive } from './reader-view.js';
import { anchoredScrollTop } from './scroll-anchor.js';

/** loro-prosemirror's plugin keys by their string form: this module is always
 *  loaded and must not import the lazy Loro chunk (see heading-id-guard.ts).
 *  tests/collab/remote-view-hold.test.ts pins both to the real keys. */
export const LORO_SYNC_KEY = 'loro-sync$';
export const LORO_UNDO_KEY = 'loro-undo$';

/** A place in a document that survives its block being moved. */
export interface HeldPlace {
  pos: number;
  /** Heading id of the block holding `pos`, and the offset from its start. */
  id: string | null;
  offset: number;
}

interface Hold {
  scroller: HTMLElement;
  /** Null = the caret itself (the binding has already re-resolved it). */
  place: HeldPlace | null;
  /** Viewport y the held place must keep. */
  top: number;
  /** The document and caret the correction is for; a change of either ends
   *  it. Not the state object: presence, spellcheck and plugin ticks replace
   *  that constantly without moving anything. */
  doc: PMNode;
  head: number;
}

const stillFor = (h: Hold, state: EditorState): boolean =>
  h.doc === state.doc && h.head === state.selection.head;

const MAX_REFINE_FRAMES = 8;
const TOLERANCE_PX = 1;
/** Corrections still refining, per view. */
const active = new WeakMap<EditorView, Hold>();

/** A partner's batch that adds, removes or moves whole blocks. Typing and
 *  formatting are left to the browser's scroll anchoring, which handles them,
 *  so they cost no layout read. The user's own undo renders with the same
 *  meta as a partner's change and is not one. */
export function isRemoteBlockChange(tr: Transaction, state: EditorState): boolean {
  if (!tr.docChanged) return false;
  const meta = tr.getMeta(LORO_SYNC_KEY) as { type?: string } | undefined;
  if (meta?.type !== 'non-local-updates') return false;
  const undo = (state as unknown as Record<string, { isUndoing?: { current: boolean } } | undefined>)[LORO_UNDO_KEY];
  if (undo?.isUndoing?.current) return false;
  return tr.steps.some((step, i) => {
    let structural = false;
    step.getMap().forEach((from, to) => {
      if (structural) return;
      const doc = tr.docs[i]!;
      const $from = doc.resolve(from);
      structural = !$from.parent.inlineContent || !$from.sameParent(doc.resolve(to));
    });
    return structural;
  });
}

function headingIdOf(node: PMNode): string | null {
  const head = HEADING_TYPE_NAMES.has(node.type.name) ? node : node.firstChild;
  const id = head && HEADING_TYPE_NAMES.has(head.type.name) ? head.attrs['id'] : null;
  return typeof id === 'string' && id ? id : null;
}

/** Describe `pos` so `findPlace` can find it after its block moves. */
export function describePlace(doc: PMNode, pos: number): HeldPlace {
  const $pos = doc.resolve(pos);
  for (let d = 1; d <= $pos.depth; d++) {
    const id = headingIdOf($pos.node(d));
    if (id) return { pos, id, offset: pos - $pos.before(d) };
  }
  return { pos, id: null, offset: 0 };
}

/** Where a described place is after `mapping` took the document to `doc`. */
export function findPlace(doc: PMNode, place: HeldPlace, mapping: Mappable): number {
  const mapped = mapping.mapResult(place.pos);
  // `deleted` = its block was taken out; a move put it back elsewhere.
  if (mapped.deleted && place.id) {
    let found = -1;
    // Outermost first, as describePlace: a card is met before its tag.
    doc.descendants((node, pos) => {
      if (found >= 0) return false;
      if (headingIdOf(node) === place.id) found = pos + Math.min(place.offset, node.nodeSize - 1);
      return found < 0 && !node.isTextblock;
    });
    if (found >= 0) return found;
  }
  return Math.min(mapped.pos, doc.content.size);
}

function capture(view: EditorView): Hold | null {
  const state = view.state;
  const running = active.get(view);
  // A burst: keep the original y, not one read halfway through a correction.
  if (running && stillFor(running, state)) return running;
  const dom = view.dom as HTMLElement;
  if (!dom.isConnected || readerViewActive(view) || dragController.isActive()) return null;
  const scroller = nearestScroller(dom);
  if (!scroller) return null;
  const at = { scroller, doc: state.doc, head: state.selection.head };
  const box = scroller.getBoundingClientRect();
  if (box.height <= 0) return null; // a hidden pane
  try {
    const caret = view.coordsAtPos(state.selection.head);
    if (caret.bottom > caret.top && caret.bottom > box.top && caret.top < box.bottom) {
      return { ...at, place: null, top: caret.top };
    }
    const text = dom.getBoundingClientRect();
    const hit = view.posAtCoords({
      left: text.left + Math.min(40, text.width / 2),
      top: (box.top + box.bottom) / 2,
    });
    if (!hit) return null;
    return { ...at, place: describePlace(state.doc, hit.pos), top: view.coordsAtPos(hit.pos).top };
  } catch {
    return null; // no layout to measure
  }
}

function hold(view: EditorView, h: Hold): void {
  active.set(view, h);
  const { scroller } = h;
  // The user scrolling, clicking or typing always wins.
  const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
  const stop = (): void => {
    if (active.get(view) === h) active.delete(view);
    for (const type of inputs) window.removeEventListener(type, stop, true);
  };
  for (const type of inputs) window.addEventListener(type, stop, { capture: true, passive: true });

  let left = MAX_REFINE_FRAMES;
  const step = (): void => {
    if (active.get(view) !== h || view.isDestroyed || !stillFor(h, view.state)) return stop();
    try {
      const now = view.coordsAtPos(h.place ? h.place.pos : h.head).top;
      if (Math.abs(now - h.top) >= TOLERANCE_PX) {
        scroller.scrollTop = anchoredScrollTop(scroller.scrollTop, h.top, now);
      }
    } catch {
      return stop();
    }
    if (left-- <= 0) return stop();
    requestAnimationFrame(step);
  };
  step();
}

/** `view.updateState(next)`, keeping the reader's place when `tr` (which
 *  produced `next`) is a partner adding, removing or moving blocks. */
export function updateStateHoldingView(view: EditorView, tr: Transaction, next: EditorState): void {
  const before = isRemoteBlockChange(tr, view.state) ? capture(view) : null;
  view.updateState(next);
  // A plugin's view may have dispatched from inside updateState: only an edit
  // there makes the measured place stale.
  if (!before || view.state.doc !== next.doc) return;
  const place = before.place
    ? describePlace(next.doc, findPlace(next.doc, before.place, tr.mapping))
    : null;
  hold(view, { ...before, place, doc: next.doc, head: view.state.selection.head });
}
