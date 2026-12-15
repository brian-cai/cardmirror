// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { customTitleBarAvailable, initTitleBar, titleBarInset, titleBarOverlayColors } from '../../src/editor/title-bar.js';

function setOverlay(visible: boolean | undefined): void {
  Object.defineProperty(navigator, 'windowControlsOverlay', {
    configurable: true,
    value: visible === undefined ? undefined : { visible },
  });
}

beforeEach(() => {
  document.head.innerHTML = '<title>CardMirror</title>';
  document.body.replaceChildren();
  document.documentElement.className = '';
});
afterEach(() => setOverlay(undefined));

describe('custom title bar', () => {
  it('mounts nothing where the window buttons are not drawn over the page', () => {
    setOverlay(undefined);
    expect(customTitleBarAvailable()).toBe(false);
    expect(initTitleBar(null)).toBeNull();
    setOverlay(false);
    expect(initTitleBar(null)).toBeNull();
    expect(document.querySelector('#title-bar')).toBeNull();
    expect(document.documentElement.classList.contains('pmd-custom-titlebar')).toBe(false);
  });

  it('mounts the strip, marks the root, and shows the document title', async () => {
    setOverlay(true);
    const bar = initTitleBar(null)!;
    expect(bar.id).toBe('title-bar');
    expect(bar.parentElement).toBe(document.body);
    expect(document.documentElement.classList.contains('pmd-custom-titlebar')).toBe(true);
    expect(bar.textContent).toBe('CardMirror');
    document.title = 'Warming.cmir — CardMirror';
    await new Promise((r) => setTimeout(r, 0));
    expect(bar.textContent).toBe('Warming.cmir — CardMirror');
  });

  it('tells menus and popovers how far down to stay: nothing without a strip', () => {
    expect(titleBarInset()).toBe(0);
    setOverlay(true);
    const bar = initTitleBar(null)!;
    Object.defineProperty(bar, 'offsetHeight', { value: 32 });
    expect(titleBarInset()).toBe(32);
  });

  it('dims the title while the window is in the background', () => {
    setOverlay(true);
    initTitleBar(null);
    const root = document.documentElement;
    window.dispatchEvent(new Event('blur'));
    expect(root.classList.contains('pmd-window-inactive')).toBe(true);
    window.dispatchEvent(new Event('focus'));
    expect(root.classList.contains('pmd-window-inactive')).toBe(false);
  });

  it('follows full screen from the host: the state at start, then changes', async () => {
    setOverlay(true);
    let handler: ((fullScreen: boolean) => void) | null = null;
    initTitleBar({
      isFullScreen: async () => true,
      onFullScreenChanged: (h) => {
        handler = h;
        return () => {};
      },
    });
    const root = document.documentElement;
    await new Promise((r) => setTimeout(r, 0));
    expect(root.classList.contains('pmd-fullscreen')).toBe(true);
    handler!(false);
    expect(root.classList.contains('pmd-fullscreen')).toBe(false);
    handler!(true);
    expect(root.classList.contains('pmd-fullscreen')).toBe(true);
  });

  it('works against a host without the full-screen calls', () => {
    setOverlay(true);
    expect(initTitleBar({})).not.toBeNull();
    expect(document.documentElement.classList.contains('pmd-fullscreen')).toBe(false);
  });
});

describe('titleBarOverlayColors', () => {
  it('makes the box behind the buttons transparent, in the surface color, with the text color for symbols', () => {
    expect(titleBarOverlayColors(' #f3f3f3', ' #222 ', null)).toEqual({ color: '#f3f3f300', symbolColor: '#222' });
    expect(titleBarOverlayColors('#abc', '#fff', null).color).toBe('#aabbcc00');
  });
  it('takes the hue from the last stop of the fade, which is what the strip shows under the buttons', () => {
    expect(
      titleBarOverlayColors('#d3ebd7', '#102a1c', 'linear-gradient(90deg, #d3ebd7, #cfe0ff, #e8d6ff)'),
    ).toEqual({ color: '#e8d6ff00', symbolColor: '#102a1c' });
  });
  it('passes a color it cannot make transparent through unchanged', () => {
    expect(titleBarOverlayColors('rgba(10, 20, 30, 0.5)', '#000', null).color).toBe('rgba(10, 20, 30, 0.5)');
  });
});

describe('style.css under the title strip', () => {
  it('sizes nothing with raw vh, which counts the strip (use --app-vh / --app-height)', () => {
    const css = readFileSync('src/editor/style.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const raw = css
      .split('\n')
      .filter((l) => /\d+vh\b/.test(l))
      .map((l) => l.trim())
      // The definition itself, "the rest of the window under the ribbon"
      // (which holds the strip), and the timer pop-out (no strip).
      .filter((l) => !l.startsWith('--app-height:') && !l.includes('var(--ribbon-height)') && l !== 'height: 100vh;');
    expect(raw).toEqual([]);
  });
});
