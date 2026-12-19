// @vitest-environment jsdom
/**
 * A power cut with a never-saved document and an unsaved edit, then the
 * user starts CardMirror by double-clicking a file. Both drafts are
 * offered, and neither can be written over the file that is open. Whole
 * app on a fake disk (see _harness.ts).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { bootApp, cmirBytes, sampleDoc, type App } from './_harness.js';

const OPEN = '/docs/Open.cmir';
let app: App;
const draft = (uid: string, filename: string, handle: string | null, text: string) => ({
  uid,
  filename,
  handle,
  format: handle ? ('cmir' as const) : null,
  savedAt: new Date().toISOString(),
  bytes: cmirBytes(sampleDoc(text)),
});
const row = (name: string): HTMLElement =>
  [...document.querySelectorAll<HTMLElement>('.pmd-recovery-sidebar-row')].find((r) =>
    r.querySelector('.pmd-recovery-sidebar-row-name')?.textContent?.includes(name),
  )!;
const spawned: Array<{ filename: string; handle: unknown; uid?: string | null; markDirty?: boolean; bytes: Uint8Array }> = [];

beforeAll(async () => {
  app = await bootApp({
    open: { path: OPEN, doc: sampleDoc('Saved words') },
    journals: [draft('u-new', 'Untitled', null, 'Never saved'), draft('u-open', 'Open.cmir', OPEN, 'Newer words')],
    api: {
      spawnWindow: async (p: (typeof spawned)[number]) => void spawned.push(p),
    } as never,
  });
}, 60_000);

describe('drafts after a power cut, launched by double-clicking a file', () => {
  it('offers the never-saved document beside the opened file', async () => {
    await app.until(() => document.querySelectorAll('.pmd-recovery-sidebar-row').length === 2, 'both drafts');
    expect(app.view().state.doc.textContent).toBe('TagSaved words');
    expect(row('Untitled')).toBeTruthy();
  });

  it('opens it as an unsaved document in its own window', async () => {
    row('Untitled').querySelector<HTMLElement>('.pmd-recovery-sidebar-row-btn-open')!.click();
    await app.until(() => spawned.length === 1, 'the new window');
    expect(spawned[0]).toMatchObject({ handle: null, uid: 'u-new', markDirty: true });
    expect(app.disk.journals.has('u-new')).toBe(true);
  });

  it('a draft of the open file never writes over it', async () => {
    row('Open.cmir').querySelector<HTMLElement>('.pmd-recovery-sidebar-row-btn-save')!.click();
    await app.until(() => app.dialog() !== null, 'the Save As question');
    expect(app.textOnDisk(OPEN)).toBe('TagSaved words');
    expect(app.disk.writes.get(OPEN) ?? 0).toBe(0);
    expect(app.disk.registered.has(OPEN)).toBe(true);
    app.clickDialog('Cancel');
    await app.settle();
    expect(app.disk.journals.has('u-open')).toBe(true);
  });
});
