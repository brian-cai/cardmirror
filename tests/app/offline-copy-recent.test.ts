// @vitest-environment jsdom
/**
 * Opening a recent whose cloud file can't be downloaded: its offline copy
 * opens as a separate document, the recent stays, and Save never touches
 * the original. Whole app on a fake disk (see _harness.ts).
 */
import { expect, it } from 'vitest';
import { bootApp, cmirBytes, sampleDoc } from './_harness.js';

const CLOUD = '/Dropbox/Cloud.cmir';

it('opens the offline copy from Recents with no file behind it', async () => {
  localStorage.setItem(
    'pmd-recent-files',
    JSON.stringify([{ handle: CLOUD, filename: 'Cloud.cmir', format: 'cmir', lastOpenedAt: 1 }]),
  );
  let status = 'unavailable';
  const app = await bootApp({
    files: { [CLOUD]: cmirBytes(sampleDoc('Original')) },
    api: {
      openDocumentAtPath: async () =>
        status === 'ok'
          ? {
              status,
              file: {
                name: 'Cloud (offline copy 2026-12-19).cmir',
                bytes: cmirBytes(sampleDoc('Copied words')),
                handle: null,
                format: 'cmir',
                offlineCopy: true,
              },
            }
          : { status },
    } as never,
  });
  const recents = (): Array<{ handle: string | null }> => JSON.parse(localStorage.getItem('pmd-recent-files')!);
  const clickRecent = (): void =>
    [...document.querySelectorAll<HTMLElement>('.pmd-home-recent-name')]
      .find((n) => n.textContent === 'Cloud')!
      .click();

  clickRecent(); // unreachable, no copy: stays in the list
  await app.settle();
  expect(recents().map((r) => r.handle)).toEqual([CLOUD]);

  status = 'ok';
  clickRecent();
  await app.until(() => app.view().state.doc.textContent === 'TagCopied words', 'the offline copy');
  expect(recents().map((r) => r.handle)).toEqual([CLOUD]);
  expect(app.disk.registered.has(CLOUD)).toBe(false);

  app.type(' edited');
  const saving = app.mod.runSaveFlow();
  await app.until(() => app.dialog() !== null, 'the Save As question');
  app.clickDialog('Cancel');
  await saving;
  expect(app.textOnDisk(CLOUD)).toBe('TagOriginal');
}, 60_000);
