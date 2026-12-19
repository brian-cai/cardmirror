// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeFileDurably } from '../../apps/desktop/src/durable-write.js';
import { resetDocWritesForTests, saveNewDoc } from '../../apps/desktop/src/doc-writes.js';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-durable-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  resetDocWritesForTests();
  await fs.rm(dir, { recursive: true, force: true });
});

/** Record the order of file flushes and renames. */
function trace(): string[] {
  const events: string[] = [];
  const open = fs.open;
  const rename = fs.rename;
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const fh = await open(...args);
    const sync = fh.sync.bind(fh);
    fh.sync = async () => {
      events.push(`sync ${path.basename(String(args[0]))}`);
      await sync();
    };
    return fh;
  });
  vi.spyOn(fs, 'rename').mockImplementation(async (a, b) => {
    events.push('rename');
    await rename(a, b);
  });
  return events;
}

describe('writes that survive a power cut', () => {
  it('flushes a recovery copy before it replaces the previous one', async () => {
    const target = path.join(dir, 'u1.cmir-journal');
    await fs.writeFile(target, 'old');
    const events = trace();
    await writeFileDurably(target, 'new');
    expect(events.slice(0, 2)).toEqual(['sync u1.cmir-journal.tmp', 'rename']);
    expect(await fs.readFile(target, 'utf8')).toBe('new');
  });

  it('flushes a saved document before the rename', async () => {
    const events = trace();
    await saveNewDoc(path.join(dir, 'Doc.cmir'), Buffer.from('words'));
    expect(events.slice(0, 2)).toEqual(['sync .Doc.cmir.cmtmp', 'rename']);
  });

  it('keeps the previous recovery copy when the new write fails', async () => {
    const target = path.join(dir, 'u1.cmir-journal');
    await fs.writeFile(target, 'old');
    vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('ENOSPC'));
    await expect(writeFileDurably(target, 'new')).rejects.toThrow('ENOSPC');
    expect(await fs.readFile(target, 'utf8')).toBe('old');
  });

  it('a drive that refuses to flush does not fail the save', async () => {
    vi.spyOn(fs, 'open').mockRejectedValue(new Error('EINVAL'));
    const target = path.join(dir, 'Doc.cmir');
    await saveNewDoc(target, Buffer.from('words'));
    expect(await fs.readFile(target, 'utf8')).toBe('words');
  });
});
