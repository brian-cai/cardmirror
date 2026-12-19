// @vitest-environment jsdom
/**
 * The reader's place across a partner's card move (remote-view-hold.ts).
 * jsdom has no layout, so each block gets a fake 100px row: enough to check
 * which position is held and by how much the view scrolls.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Plugin, TextSelection, type Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { LoroUndoPlugin, loroSyncPluginKey, loroUndoPluginKey, undo } from 'loro-prosemirror';
import { createLoroPeers, syncAll, settle, docOf, cardNode, findText, type LoroPeer } from './_loro-helpers.js';
import {
  LORO_SYNC_KEY,
  LORO_UNDO_KEY,
  describePlace,
  findPlace,
  isRemoteBlockChange,
  updateStateHoldingView,
} from '../../src/editor/remote-view-hold.js';

const ROW = 100;
const VIEW_H = 400;
const NAMES = Array.from({ length: 12 }, (_, i) => `Card${i}x`);
let peers: LoroPeer[] = [];
let scroller: HTMLElement;
let ticks = false;
let seen: Array<{ tr: Transaction; block: boolean }> = [];

const rowOf = (d: PMNode, pos: number): number => d.resolve(pos).index(0);
const startOf = (d: PMNode, i: number): number => {
  let p = 0;
  for (let k = 0; k < i; k++) p += d.child(k).nodeSize;
  return p;
};
const rect = (top: number, height: number): DOMRect =>
  ({ top, bottom: top + height, left: 0, right: 500, width: 500, height, x: 0, y: top }) as DOMRect;

function wire(view: EditorView): void {
  scroller = document.createElement('div');
  scroller.style.overflowY = 'auto';
  document.body.appendChild(scroller);
  scroller.appendChild(view.dom);
  scroller.getBoundingClientRect = () => rect(0, VIEW_H);
  (view.dom as HTMLElement).getBoundingClientRect = () => rect(-scroller.scrollTop, NAMES.length * ROW);
  view.coordsAtPos = (pos) => rect(rowOf(view.state.doc, pos) * ROW - scroller.scrollTop, 20);
  view.posAtCoords = ({ top }) => {
    const pos = startOf(view.state.doc, Math.floor((top + scroller.scrollTop) / ROW)) + 2;
    return { pos, inside: pos };
  };
  view.setProps({
    dispatchTransaction(tr) {
      seen.push({ tr, block: isRemoteBlockChange(tr, view.state) });
      updateStateHoldingView(view, tr, view.state.apply(tr));
    },
  });
}
const caretTo = (v: EditorView, text: string): void =>
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, findText(v.state.doc, text).from + 2)));
const screenY = (v: EditorView, text: string): number => v.coordsAtPos(findText(v.state.doc, text).from).top;
function moveCard(v: EditorView, from: number, count: number, to: number): void {
  const d = v.state.doc;
  const a = startOf(d, from);
  const b = startOf(d, from + count);
  const slice = d.slice(a, b);
  const tr = v.state.tr.delete(a, b);
  tr.insert(tr.mapping.map(startOf(d, to)), slice.content);
  v.dispatch(tr);
}
const flag = globalThis as { __CM_MOVABLE_LIST__?: boolean };

beforeEach(async () => {
  flag.__CM_MOVABLE_LIST__ = true; // what a session sets
  peers = await createLoroPeers(docOf(...NAMES.map((n) => cardNode(n, [`${n} body`]))), 2, (doc) => [
    LoroUndoPlugin({ doc: doc as Parameters<typeof LoroUndoPlugin>[0]['doc'] }),
    // Plugins that dispatch a meta-only tick from inside updateState.
    new Plugin({
      view: () => ({
        update(view, prev) {
          if (ticks && view.state.doc !== prev.doc) view.dispatch(view.state.tr.setMeta('tick', 1));
        },
      }),
    }),
  ]);
  wire(peers[0]!.view);
  seen = [];
});
afterEach(() => {
  for (const p of peers) p.destroy();
  document.body.innerHTML = '';
  flag.__CM_MOVABLE_LIST__ = undefined;
  ticks = false;
});

describe('a partner moving cards', () => {
  it('matches the binding by its real plugin keys', () => {
    const keyOf = (k: unknown): string => (k as { key: string }).key;
    expect(keyOf(loroSyncPluginKey)).toBe(LORO_SYNC_KEY);
    expect(keyOf(loroUndoPluginKey)).toBe(LORO_UNDO_KEY);
  });

  it.each([
    ['its card moved down', 5, 1, 11],
    ['its card moved up', 5, 1, 0],
    ['a run of cards moved past it', 1, 3, 10],
    ['the section around it moved', 4, 3, 11],
  ])('keeps the caret where it was on screen: %s', async (_name, from, count, to) => {
    const [a, b] = peers as [LoroPeer, LoroPeer];
    scroller.scrollTop = 350;
    caretTo(a.view, 'Card5x body');
    const y = screenY(a.view, 'Card5x body');
    moveCard(b.view, from, count, to);
    await syncAll([b, a]);
    expect(a.doc().eq(b.doc())).toBe(true);
    expect(a.view.state.selection.$head.parent.textContent).toBe('Card5x body');
    expect(screenY(a.view, 'Card5x body')).toBe(y);
  });

  it('holds the card being read when the caret is off screen', async () => {
    const [a, b] = peers as [LoroPeer, LoroPeer];
    caretTo(a.view, 'Card0x body');
    scroller.scrollTop = 450; // the middle of the view is Card6x
    const y = screenY(a.view, 'Card6x body');
    moveCard(b.view, 6, 1, 11);
    await syncAll([b, a]);
    expect(screenY(a.view, 'Card6x body')).toBe(y);
    expect(a.view.state.selection.$head.parent.textContent).toBe('Card0x body');
  });

  it('survives plugin and presence ticks during and after the update', async () => {
    const [a, b] = peers as [LoroPeer, LoroPeer];
    ticks = true;
    scroller.scrollTop = 350;
    caretTo(a.view, 'Card5x body');
    const y = screenY(a.view, 'Card5x body');
    moveCard(b.view, 5, 1, 11);
    await syncAll([b, a]);
    expect(screenY(a.view, 'Card5x body')).toBe(y);
    // A late layout shift (a card getting its real height) after a tick.
    moveCard(b.view, 11, 1, 2);
    a.import(b.exportAll());
    await settle(1);
    a.view.dispatch(a.view.state.tr.setMeta('presence', 1));
    scroller.scrollTop += 40;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(screenY(a.view, 'Card5x body')).toBe(y);
  });

  it('lets the user scroll away from the held place', async () => {
    const [a, b] = peers as [LoroPeer, LoroPeer];
    scroller.scrollTop = 350;
    caretTo(a.view, 'Card5x body');
    moveCard(b.view, 5, 1, 11);
    b.ldoc.commit();
    a.import(b.exportAll());
    await settle(1);
    window.dispatchEvent(new Event('wheel'));
    scroller.scrollTop = 0;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(scroller.scrollTop).toBe(0);
  });

  it('leaves partner typing and the user\'s own undo alone', async () => {
    const [a, b] = peers as [LoroPeer, LoroPeer];
    b.view.dispatch(b.view.state.tr.insertText('hi', findText(b.doc(), 'Card2x body').from));
    await syncAll([b, a]);
    const remote = (): typeof seen =>
      seen.filter((s) => s.tr.docChanged && (s.tr.getMeta(LORO_SYNC_KEY) as { type?: string })?.type === 'non-local-updates');
    expect(remote()).toHaveLength(1);
    moveCard(a.view, 5, 1, 11);
    await settle();
    undo(a.view.state, a.view.dispatch);
    await settle();
    expect(remote()).toHaveLength(2);
    expect(remote().map((s) => s.block)).toEqual([false, false]);
  });
});

it('finds a moved heading, and stays at the gap of a deleted card', async () => {
  const { schema } = await import('../../src/schema/index.js');
  const heading = schema.nodes['block']!.create({ id: 'h1' }, schema.text('Heading'));
  const d = docOf(cardNode('One', ['a']), heading, cardNode('Two', ['b']));
  const state = (await import('prosemirror-state')).EditorState.create({ doc: d });
  const at = startOf(d, 1);
  const place = describePlace(d, at + 3);
  const cut = state.tr.delete(at, at + heading.nodeSize);
  expect(findPlace(cut.doc, place, cut.mapping)).toBe(at);
  cut.insert(0, heading);
  expect(findPlace(cut.doc, place, cut.mapping)).toBe(3);
});
