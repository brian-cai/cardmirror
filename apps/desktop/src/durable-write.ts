/**
 * Flushing writes to the physical disk, so a power cut can't undo them.
 *
 * Stage-then-rename alone survives an app crash but not a power cut: the
 * system may record the rename before the new bytes have left its memory,
 * and the file comes back empty, with the previous good version already
 * replaced. Flushing the staged file before the rename closes that gap.
 *
 * Flushing is best-effort: some network and cloud mounts refuse it or
 * stall on it, and that must never fail (or hang) a save.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/** Stop waiting for a flush after this long; it carries on by itself. */
export const FLUSH_TIMEOUT_MS = 3_000;

async function syncPath(target: string, flags: string): Promise<void> {
  const fh = await fs.open(target, flags);
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

function bestEffort(work: Promise<void>): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    work.then(done, done);
  });
}

/** Flush a file just written. ('r+': Windows only flushes a file opened
 *  for writing.) */
export function flushFile(filePath: string): Promise<void> {
  return bestEffort(syncPath(filePath, 'r+'));
}

/** Flush the folder entry after a rename into it. Windows has no such
 *  call (NTFS journals its own renames). */
export function flushDirOf(filePath: string): Promise<void> {
  if (process.platform === 'win32') return Promise.resolve();
  return bestEffort(syncPath(path.dirname(filePath), 'r'));
}

/** Replace `finalPath` with `data`: the old contents stay until the new
 *  ones are safely on disk. */
export async function writeFileDurably(finalPath: string, data: string | Buffer): Promise<void> {
  const tmpPath = `${finalPath}.tmp`;
  await fs.writeFile(tmpPath, data);
  await flushFile(tmpPath);
  await fs.rename(tmpPath, finalPath);
  await flushDirOf(finalPath);
}
