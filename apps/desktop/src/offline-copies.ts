/**
 * Offline copies: the last version of each cloud document (Dropbox,
 * OneDrive, …) that was opened or saved here, kept in the app's own
 * folder. The sync client may drop its local download at any time
 * ("online-only"), and then the file can't be opened on a plane; this
 * copy can.
 *
 * A copy is only ever offered as a separate, unsaved document (no path),
 * so it can never be saved over the real file by accident.
 *
 * One file per document, named by the hash of its path: a JSON header
 * line, then the raw bytes exactly as they were on disk (a password-
 * protected file stays encrypted). The total is capped, least recently
 * used first.
 *
 * Pure Node (no `electron` import), so it is unit-tested on real files.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const EXT = '.offline-copy';

export interface OfflineCopy {
  name: string;
  /** When CardMirror last read or wrote this version (ms). */
  savedAt: number;
  bytes: Buffer;
}

export interface OfflineCopies {
  keep(filePath: string, bytes: Buffer): Promise<void>;
  get(filePath: string): Promise<OfflineCopy | null>;
  clear(): Promise<void>;
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export function createOfflineCopies(opts: {
  root: string;
  maxBytes: number;
  now?: () => number;
}): OfflineCopies {
  const now = opts.now ?? Date.now;
  const fileFor = (p: string): string => path.join(opts.root, `${sha256(path.resolve(p))}${EXT}`);
  // One queue: writes, pruning and clearing never overlap.
  let tail: Promise<void> = Promise.resolve();
  const queue = (task: () => Promise<void>): Promise<void> => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };

  async function list(): Promise<string[]> {
    const names = await fs.readdir(opts.root).catch(() => [] as string[]);
    return names.filter((n) => n.endsWith(EXT) || n.endsWith(`${EXT}.tmp`)).map((n) => path.join(opts.root, n));
  }

  async function prune(keepPath: string): Promise<void> {
    const files: { file: string; size: number; mtimeMs: number }[] = [];
    for (const file of await list()) {
      const st = await fs.stat(file).catch(() => null);
      if (st) files.push({ file, size: st.size, mtimeMs: st.mtimeMs });
    }
    let total = files.reduce((n, f) => n + f.size, 0);
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of files) {
      if (total <= opts.maxBytes) break;
      if (f.file === keepPath) continue;
      await fs.unlink(f.file).catch(() => {});
      total -= f.size;
    }
  }

  return {
    keep: (filePath, bytes) =>
      queue(async () => {
        if (bytes.length === 0 || bytes.length > opts.maxBytes) return;
        const target = fileFor(filePath);
        const header = JSON.stringify({
          path: path.resolve(filePath),
          name: path.basename(filePath),
          savedAt: now(),
          hash: sha256(bytes),
        });
        await fs.mkdir(opts.root, { recursive: true });
        const tmp = `${target}.tmp`;
        await fs.writeFile(tmp, Buffer.concat([Buffer.from(`${header}\n`), bytes]));
        await fs.rename(tmp, target);
        await prune(target);
      }),
    async get(filePath) {
      try {
        const raw = await fs.readFile(fileFor(filePath));
        const split = raw.indexOf(0x0a);
        const header = JSON.parse(raw.subarray(0, split).toString('utf8')) as {
          name: string;
          savedAt: number;
          hash: string;
        };
        const bytes = raw.subarray(split + 1);
        if (sha256(bytes) !== header.hash) return null; // damaged: never offer it
        return { name: header.name, savedAt: header.savedAt, bytes };
      } catch {
        return null;
      }
    },
    clear: () =>
      queue(async () => {
        for (const file of await list()) await fs.unlink(file).catch(() => {});
      }),
  };
}

/** "File.docx" → "File (offline copy 2026-12-19).docx", so a Save As of
 *  the copy doesn't suggest the original's name. */
export function offlineCopyName(name: string, savedAt: number): string {
  const d = new Date(savedAt);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const ext = path.extname(name);
  return `${path.basename(name, ext)} (offline copy ${day})${ext}`;
}

/** Limits reads of files that still have to be downloaded. Such a read can
 *  block its thread for as long as the sync client takes (forever, with no
 *  internet), and the app has only four file threads for everything,
 *  saves and recovery copies included. At most `max` run at once, the rest
 *  wait their turn without a thread, and opening the same file again joins
 *  the read already running. */
export function createReadGate(max = 2): (key: string, read: () => Promise<Buffer>) => Promise<Buffer> {
  const running = new Map<string, Promise<Buffer>>();
  const waiting: Array<() => void> = [];
  let free = max;
  return (key, read) => {
    const same = running.get(key);
    if (same) return same;
    const run = (async () => {
      if (free > 0) free--;
      else await new Promise<void>((r) => waiting.push(r)); // handed the slot
      try {
        return await read();
      } finally {
        running.delete(key);
        const next = waiting.shift();
        if (next) next();
        else free++;
      }
    })();
    running.set(key, run);
    return run;
  };
}

export type OpenOutcome =
  | { kind: 'file'; bytes: Buffer }
  | { kind: 'copy'; copy: OfflineCopy }
  | { kind: 'cancelled' };

/** Open a cloud file, falling back to its offline copy when the file
 *  can't be read or doesn't arrive within `patienceMs`. With no copy it
 *  behaves exactly like a plain read (waits; rejects on failure). */
export async function readOrOfferCopy(deps: {
  /** Reads the whole file; rejects when it can't be had in full. */
  read: () => Promise<Buffer>;
  getCopy: () => Promise<OfflineCopy | null>;
  /** `waiting`: the read is still going, so waiting longer is a choice.
   *  `settled` aborts when the read finishes while the question is up. */
  ask: (copy: OfflineCopy, waiting: boolean, settled: AbortSignal) => Promise<'copy' | 'wait' | 'cancel'>;
  patienceMs: number;
}): Promise<OpenOutcome> {
  const reading = deps.read().then(
    (bytes) => ({ ok: true as const, bytes }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([
    reading,
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), deps.patienceMs);
    }),
  ]);
  clearTimeout(timer);
  if (early?.ok) return { kind: 'file', bytes: early.bytes };

  const copy = await deps.getCopy();
  if (!early && copy) {
    const settled = new AbortController();
    const asked = deps.ask(copy, true, settled.signal);
    const first = await Promise.race([asked, reading]);
    if (typeof first === 'string') {
      if (first === 'copy') return { kind: 'copy', copy };
      if (first === 'cancel') return { kind: 'cancelled' };
    } else {
      settled.abort();
      await asked.catch(() => {});
    }
  }
  const result = await reading;
  if (result.ok) return { kind: 'file', bytes: result.bytes };
  if (!copy) throw result.err;
  return (await deps.ask(copy, false, new AbortController().signal)) === 'copy'
    ? { kind: 'copy', copy }
    : { kind: 'cancelled' };
}
