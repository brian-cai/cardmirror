/**
 * Card-menu Standardize Highlighting (`standardizeHighlightCard`):
 * with an empty selection it recolors only the card under the cursor
 * (selecting it first, like Alt-A), never the whole doc; with a
 * selection it recolors just the selection.
 */

import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { schema, newHeadingId } from '../../src/schema/index.js';
import { getRibbonCommand, type RibbonContext } from '../../src/editor/ribbon-commands.js';

const { nodes, marks } = schema;
const hl = (color: string): Mark => marks['highlight']!.create({ color });
const t = (text: string, ...m: Mark[]) => schema.text(text, m);
const card = (tagText: string, ...inline: PMNode[]) =>
  nodes['card']!.createChecked(null, [
    nodes['tag']!.create({ id: newHeadingId() }, schema.text(tagText)),
    nodes['card_body']!.create(null, inline),
  ]);

function colors(d: PMNode): string[] {
  const out: string[] = [];
  d.descendants((n) => {
    const m = n.isText ? n.marks.find((mk) => mk.type.name === 'highlight') : undefined;
    if (m) out.push(`${n.text}:${String(m.attrs['color'])}`);
    return true;
  });
  return out;
}

/** Minimal view stand-in: holds state, applies dispatched transactions. */
function fakeView(state: EditorState) {
  const v = {
    state,
    dispatch(tr: Parameters<EditorView['dispatch']>[0]) {
      v.state = v.state.apply(tr);
    },
  };
  return v;
}

describe('standardizeHighlightCard', () => {
  const d = () =>
    nodes['doc']!.createChecked(null, [
      card('One', t('a', hl('green')), t('b', hl('cyan'))),
      card('Two', t('c', hl('green'))),
    ]);
  const firstCard = (doc: PMNode) => ({ from: 1, to: 1 + doc.firstChild!.nodeSize - 1 });

  function setup(sel: (doc: PMNode) => TextSelection) {
    const doc = d();
    const base = EditorState.create({ doc });
    const view = fakeView(base.apply(base.tr.setSelection(sel(doc))));
    // Only the two hooks this command reads.
    const ctx = {
      highlightColor: () => 'yellow',
      selectCurrentHeading: () => {
        const r = firstCard(view.state.doc);
        view.dispatch(
          view.state.tr.setSelection(
            TextSelection.between(view.state.doc.resolve(r.from), view.state.doc.resolve(r.to)),
          ),
        );
      },
    } as unknown as RibbonContext;
    const cmd = getRibbonCommand('standardizeHighlightCard', ctx);
    return { view, ok: cmd(view.state, view.dispatch, view as unknown as EditorView) };
  }

  it('empty selection: recolors only the card under the cursor', () => {
    const { view, ok } = setup((doc) => TextSelection.create(doc, 8));
    expect(ok).toBe(true);
    expect(colors(view.state.doc)).toEqual(['ab:yellow', 'c:green']);
  });

  it('with a selection: recolors just the selection', () => {
    // Select only "a" (tag "One" = pos 2..5, body opens at 6, "a" at 7..8).
    const { view, ok } = setup((doc) => TextSelection.create(doc, 7, 8));
    expect(ok).toBe(true);
    expect(colors(view.state.doc)).toEqual(['a:yellow', 'b:cyan', 'c:green']);
  });
});
