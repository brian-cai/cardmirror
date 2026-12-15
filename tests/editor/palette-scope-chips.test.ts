// @vitest-environment jsdom
/**
 * Search Everything's category chips: the click equivalent of the typed
 * prefixes. Clicking one rewrites the bar to `<prefix> <query>` (keeping the
 * typed text), the active chip and the placeholder follow typed prefixes too,
 * and clicking the active chip goes back to All.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/editor/file-search-client.js', async () => ({
  getFileIndexClient: async () => null,
  setFileIndexClientForTests: () => {},
}));

import { quickCardSearchUI } from '../../src/editor/quick-card-search-ui.js';

const input = (): HTMLInputElement => document.querySelector<HTMLInputElement>('.pmd-qcs-input')!;
const chips = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.pmd-qcs-scope')];
const chip = (label: string): HTMLButtonElement => chips().find((c) => c.textContent === label)!;
const active = (): string[] =>
  chips().filter((c) => c.classList.contains('pmd-qcs-scope-active')).map((c) => c.textContent ?? '');
function type(q: string): void {
  input().value = q;
  input().dispatchEvent(new Event('input', { bubbles: true }));
}
function open(): void {
  quickCardSearchUI.open({ view: null, paneEl: null, runCommand: () => {}, openFilePath: () => {} });
}

afterEach(() => {
  quickCardSearchUI.close();
  document.body.innerHTML = '';
});

describe('palette scope chips', () => {
  it('opens on All, with a chip per category and a placeholder naming them', () => {
    open();
    expect(chips().map((c) => c.textContent)).toEqual(
      expect.arrayContaining(['All', 'Files', 'Commands', 'Cards', 'Settings']),
    );
    expect(active()).toEqual(['All']);
    expect(input().placeholder).toMatch(/files, commands, cards, settings/i);
  });

  it('clicking a chip sets the prefix and keeps what was typed', () => {
    open();
    type('save as');
    chip('Commands').click();
    expect(input().value).toBe('c save as');
    expect(active()).toEqual(['Commands']);
    expect(input().placeholder).toBe('Search commands…');
    chip('Settings').click();
    expect(input().value).toBe('s save as');
    expect(active()).toEqual(['Settings']);
  });

  it('follows a typed prefix, and clicking the active chip returns to All', () => {
    open();
    type('f spending');
    expect(active()).toEqual(['Files']);
    chip('Files').click();
    expect(input().value).toBe('spending');
    expect(active()).toEqual(['All']);
  });
});
