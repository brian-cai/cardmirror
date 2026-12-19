// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createOfflineCopies,
  createReadGate,
  offlineCopyName,
  readOrOfferCopy,
  type OfflineCopy,
} from '../../apps/desktop/src/offline-copies.js';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-offline-'));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

describe('the store', () => {
  it('returns the newest version byte for byte, newlines included', async () => {
    const s = createOfflineCopies({ root, maxBytes: 1e6, now: () => 42 });
    await s.keep('/Dropbox/A.docx', Buffer.from('one'));
    const bytes = Buffer.from([0x50, 0x4b, 0x0a, 0x00, 0xff, 0x0a]);
    await s.keep('/Dropbox/A.docx', bytes);
    expect(await s.get('/Dropbox/A.docx')).toEqual({ name: 'A.docx', savedAt: 42, bytes });
    expect(await s.get('/Dropbox/B.docx')).toBeNull();
  });

  it('never offers a damaged copy', async () => {
    const s = createOfflineCopies({ root, maxBytes: 1e6 });
    await s.keep('/Dropbox/A.docx', Buffer.from('whole file'));
    const file = path.join(root, (await fs.readdir(root))[0]!);
    await fs.truncate(file, (await fs.stat(file)).size - 3);
    expect(await s.get('/Dropbox/A.docx')).toBeNull();
  });

  it('drops the oldest copies past the cap, and clear removes all', async () => {
    const s = createOfflineCopies({ root, maxBytes: 2600 });
    await s.keep('/d/old.docx', Buffer.alloc(1000, 1));
    await fs.utimes(path.join(root, (await fs.readdir(root))[0]!), 1, 1);
    await s.keep('/d/mid.docx', Buffer.alloc(1000, 2));
    await s.keep('/d/new.docx', Buffer.alloc(1000, 3));
    expect(await s.get('/d/old.docx')).toBeNull();
    expect(await s.get('/d/new.docx')).not.toBeNull();
    await s.clear();
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('names the copy apart from the original', () => {
    expect(offlineCopyName('2AC.docx', new Date(2026, 11, 9).getTime())).toBe('2AC (offline copy 2026-12-09).docx');
  });
});

describe('opening a cloud file', () => {
  const copy: OfflineCopy = { name: 'A.docx', savedAt: 1, bytes: Buffer.from('copy') };
  const file = Buffer.from('file');
  const never = (): Promise<Buffer> => new Promise(() => {});
  const base = { getCopy: async () => copy, patienceMs: 5 };

  it('opens the real file without asking when it arrives', async () => {
    const ask = vi.fn();
    expect(await readOrOfferCopy({ ...base, read: async () => file, ask })).toEqual({ kind: 'file', bytes: file });
    expect(ask).not.toHaveBeenCalled();
  });

  it('offers the copy when the download hangs', async () => {
    const ask = vi.fn(async () => 'copy' as const);
    expect(await readOrOfferCopy({ ...base, read: never, ask })).toEqual({ kind: 'copy', copy });
    expect(ask).toHaveBeenCalledWith(copy, true, expect.anything());
  });

  it('offers the copy when the read fails, and cancel opens nothing', async () => {
    const read = async (): Promise<Buffer> => Promise.reject(new Error('ETIMEDOUT'));
    expect(await readOrOfferCopy({ ...base, read, ask: async () => 'copy' })).toEqual({ kind: 'copy', copy });
    expect(await readOrOfferCopy({ ...base, read, ask: async () => 'cancel' })).toEqual({ kind: 'cancelled' });
  });

  it('closes the question and opens the real file if it arrives meanwhile', async () => {
    let arrive!: (b: Buffer) => void;
    const read = (): Promise<Buffer> => new Promise((r) => (arrive = r));
    let closed = false;
    const ask = (_c: OfflineCopy, _w: boolean, settled: AbortSignal): Promise<'cancel'> =>
      new Promise((r) => {
        settled.addEventListener('abort', () => {
          closed = true;
          r('cancel');
        });
        arrive(file);
      });
    expect(await readOrOfferCopy({ ...base, read, ask })).toEqual({ kind: 'file', bytes: file });
    expect(closed).toBe(true);
  });

  it('keeps waiting when told to', async () => {
    let arrive!: (b: Buffer) => void;
    const read = (): Promise<Buffer> => new Promise((r) => (arrive = r));
    const ask = async (): Promise<'wait'> => {
      setTimeout(() => arrive(file), 5);
      return 'wait';
    };
    expect(await readOrOfferCopy({ ...base, read, ask })).toEqual({ kind: 'file', bytes: file });
  });

  it('with no copy, behaves like a plain read', async () => {
    const ask = vi.fn();
    const read = async (): Promise<Buffer> => Promise.reject(new Error('ENOENT'));
    await expect(readOrOfferCopy({ read, ask, getCopy: async () => null, patienceMs: 5 })).rejects.toThrow('ENOENT');
    expect(ask).not.toHaveBeenCalled();
  });
});

describe('reads that wait on a download', () => {
  it('only two run at once, the same file shares one, and a failure frees the slot', async () => {
    const gate = createReadGate(2);
    const started: string[] = [];
    const settle = new Map<string, { ok: (b: Buffer) => void; fail: (e: Error) => void }>();
    const open = (k: string): Promise<Buffer> =>
      gate(k, () => {
        started.push(k);
        return new Promise((ok, fail) => settle.set(k, { ok, fail }));
      });
    const a = open('a');
    const again = open('a');
    const b = open('b');
    const c = open('c');
    await Promise.resolve();
    expect(started).toEqual(['a', 'b']);
    settle.get('b')!.fail(new Error('offline'));
    await expect(b).rejects.toThrow('offline');
    await vi.waitFor(() => expect(started).toEqual(['a', 'b', 'c']));
    settle.get('a')!.ok(Buffer.from('A'));
    settle.get('c')!.ok(Buffer.from('C'));
    expect((await Promise.all([a, again, c])).map(String)).toEqual(['A', 'A', 'C']);
  });
});
