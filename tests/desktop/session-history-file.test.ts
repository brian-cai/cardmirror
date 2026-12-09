// @vitest-environment node
/**
 * Session history files: the listing reads only the head of each file (the
 * snapshot, most of it, is the last key) and must agree with a full parse.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  parseHistoryEnvelope,
  readHistoryHeader,
  headerWithUpdates,
  mergeHistoryUpdates,
  parseHistoryUpdates,
} from '../../apps/desktop/src/session-history-file.js';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-session-history-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** Written exactly as main's host:write-history does: JSON.stringify, the
 *  snapshot last. */
async function writeEnvelope(name: string, over: Record<string, unknown> = {}): Promise<string> {
  const env = {
    v: 1,
    roomId: 'room-1',
    docTitle: 'Aff — “Warming” \\ "quoted" ,"snapshotB64":"',
    startedAt: 1000,
    updatedAt: 2000,
    changeTimes: Array.from({ length: 5000 }, (_, i) => ({ peer: 'p', counter: i, at: i })),
    snapshotB64: Buffer.alloc(300_000, 7).toString('base64'),
    ...over,
  };
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(env));
  return file;
}

describe('readHistoryHeader', () => {
  it('matches a full parse, past a head chunk of change times and a tricky title', async () => {
    const file = await writeEnvelope('a.cmir-history');
    const text = await fs.readFile(file, 'utf8');
    const full = parseHistoryEnvelope(text)!;
    expect(await readHistoryHeader(file)).toEqual({
      roomId: full.roomId,
      docTitle: full.docTitle,
      startedAt: full.startedAt,
      updatedAt: full.updatedAt,
      sizeBytes: Buffer.byteLength(text),
    });
  });

  it('rejects what a full parse rejects', async () => {
    expect(await readHistoryHeader(await writeEnvelope('b', { snapshotB64: '' }))).toBeNull();
    expect(await readHistoryHeader(await writeEnvelope('c', { v: 2 }))).toBeNull();
    expect(await readHistoryHeader(await writeEnvelope('d', { roomId: '' }))).toBeNull();
    const torn = path.join(dir, 'e');
    await fs.writeFile(torn, '{"v":1,"roomId":"r"');
    expect(await readHistoryHeader(torn)).toBeNull();
  });

  it('falls back to a full parse when the snapshot is not the last key', async () => {
    const file = path.join(dir, 'f');
    await fs.writeFile(
      file,
      JSON.stringify({ snapshotB64: 'AAAA', v: 1, roomId: 'r', startedAt: 1, updatedAt: 2, changeTimes: [] }),
    );
    expect((await readHistoryHeader(file))?.roomId).toBe('r');
  });

  it('a file torn in the middle of its snapshot is not listed (it could not be opened)', async () => {
    const whole = await writeEnvelope('g');
    const text = await fs.readFile(whole, 'utf8');
    const torn = path.join(dir, 'g-torn');
    await fs.writeFile(torn, text.slice(0, text.length - 5000));
    expect(parseHistoryEnvelope(await fs.readFile(torn, 'utf8')), 'a full parse rejects it').toBeNull();
    expect(await readHistoryHeader(torn)).toBeNull();
  });

  it('a valid file whose head cannot be cut at the snapshot key is still listed', async () => {
    // The key text inside a nested value, before the real snapshot: the
    // head is cut mid-array and does not parse. The full parse lists it.
    const file = path.join(dir, 'h');
    await fs.writeFile(
      file,
      JSON.stringify({
        v: 1,
        roomId: 'nested',
        docTitle: 'T',
        startedAt: 1,
        updatedAt: 2,
        changeTimes: [{ peer: 'p', counter: 1, at: 1, snapshotB64: 'decoy' }],
        snapshotB64: 'AAAA',
      }),
    );
    expect((await readHistoryHeader(file))?.roomId).toBe('nested');
  });
});

describe('appended changes (the -updates file)', () => {
  const env = {
    v: 1 as const,
    roomId: 'r1',
    docTitle: 'Old title',
    startedAt: 1,
    updatedAt: 10,
    changeTimes: [{ peer: 'a', counter: 5, at: 10 }],
    snapshotB64: 'AAAA',
  };

  it('skips a torn last line and junk', () => {
    const text =
      JSON.stringify({ updatedAt: 20, changeTimes: [{ peer: 'a', counter: 9, at: 20 }], updateB64: 'BBBB' }) +
      '\n' +
      JSON.stringify({ updatedAt: 30, updateB64: '' }) +
      '\n{"updatedAt": 40, "updateB';
    const lines = parseHistoryUpdates(text);
    expect(lines.map((l) => l.updateB64)).toEqual(['BBBB']);
  });

  it('merges: latest title, info and time; each change time once; updates in order', () => {
    const merged = mergeHistoryUpdates(env, [
      { updatedAt: 20, docTitle: 'New title', changeTimes: [{ peer: 'a', counter: 5, at: 10 }, { peer: 'b', counter: 3, at: 20 }], updateB64: 'U1' },
      { updatedAt: 30, changeTimes: [], info: { role: 'host' }, updateB64: 'U2' },
    ]);
    expect(merged.docTitle).toBe('New title');
    expect(merged.updatedAt).toBe(30);
    expect(merged.info).toEqual({ role: 'host' });
    expect(merged.changeTimes.map((t) => `${t.peer}:${t.counter}`)).toEqual(['a:5', 'b:3']);
    expect(merged.updatesB64).toEqual(['U1', 'U2']);
    expect(mergeHistoryUpdates(env, [])).toBe(env);
  });

  it('a main file rewritten after the lines (by the original CardMirror) keeps its own title', () => {
    const newer = { ...env, docTitle: 'Renamed later', updatedAt: 100 };
    const merged = mergeHistoryUpdates(newer, [
      { updatedAt: 20, docTitle: 'Stale title', changeTimes: [], info: { role: 'participant' }, updateB64: 'U1' },
    ]);
    expect(merged.docTitle).toBe('Renamed later');
    expect(merged.updatedAt).toBe(100);
    expect(merged.info).toBeUndefined();
    const h = { roomId: 'r1', docTitle: 'Renamed later', startedAt: 1, updatedAt: 100, sizeBytes: 100 };
    expect(headerWithUpdates(h, [{ updatedAt: 20, docTitle: 'Stale', changeTimes: [], updateB64: 'x' }], 40).docTitle).toBe(
      'Renamed later',
    );
  });

  it('the listing row takes their title and time, and counts their size', () => {
    const h = { roomId: 'r1', docTitle: 'Old', startedAt: 1, updatedAt: 10, sizeBytes: 100 };
    expect(headerWithUpdates(h, [{ updatedAt: 50, docTitle: 'New', changeTimes: [], updateB64: 'x' }], 40)).toEqual({
      ...h,
      docTitle: 'New',
      updatedAt: 50,
      sizeBytes: 140,
    });
  });
});
