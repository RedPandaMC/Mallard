/**
 * Bounded retries for the file operations Windows (and, rarely, network drives) refuse while
 * another process has the file open: a rename or delete over a file that an antivirus scanner,
 * the search indexer, a backup agent or another VS Code window is reading fails with EPERM,
 * EBUSY or EACCES, and clears within milliseconds. POSIX filesystems rename and unlink open files
 * freely, so on Linux and macOS the first attempt succeeds and none of this runs.
 *
 * Only transient codes are retried; ENOENT, ENOSPC and the like are real answers and propagate at
 * once. After the last attempt the original error is thrown, so callers keep their own handling.
 */
import { promises as fsp, renameSync } from 'fs';

/** Codes that mean "someone else has it open right now" (EMFILE/ENFILE: descriptors exhausted, also short-lived). */
const TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE']);

export function isTransientFsError(err: unknown): boolean {
  const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
  return typeof code === 'string' && TRANSIENT_CODES.has(code);
}

export interface FsRetryOptions {
  /** Total tries including the first (default 5). */
  attempts?: number;
  /** Delay before the second try, doubled each time (default 15 ms; about 225 ms in all). */
  delayMs?: number;
  /** Replaces the real blocking sleep (tests). */
  sleep?: (ms: number) => void;
  /** Replaces the real asynchronous sleep (tests). */
  sleepAsync?: (ms: number) => Promise<void>;
}

const DEFAULT_ATTEMPTS = 5;
const DEFAULT_DELAY_MS = 15;

/** Blocks the thread for `ms`; the retries are short and this runs only after a failure. */
function blockingSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const timerSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `op`, retrying a transient filesystem error with exponential backoff. */
export function retryFsSync<T>(op: () => T, opts: FsRetryOptions = {}): T {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS;
  const sleep = opts.sleep ?? blockingSleep;
  let delay = opts.delayMs ?? DEFAULT_DELAY_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return op();
    } catch (err) {
      if (attempt >= attempts || !isTransientFsError(err)) throw err;
      sleep(delay);
      delay *= 2;
    }
  }
}

/** {@link retryFsSync} for an asynchronous operation (never blocks the event loop). */
export async function retryFs<T>(op: () => Promise<T>, opts: FsRetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS;
  const sleep = opts.sleepAsync ?? timerSleep;
  let delay = opts.delayMs ?? DEFAULT_DELAY_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (attempt >= attempts || !isTransientFsError(err)) throw err;
      await sleep(delay);
      delay *= 2;
    }
  }
}

/** `renameSync` that survives a target another process briefly holds open (Windows EPERM/EBUSY). */
export function renameWithRetry(from: string, to: string, opts: FsRetryOptions & { rename?: typeof renameSync } = {}): void {
  const rename = opts.rename ?? renameSync;
  retryFsSync(() => rename(from, to), opts);
}

/** `unlink` that survives a file another process briefly holds open. */
export function unlinkWithRetry(file: string, opts: FsRetryOptions & { unlink?: (file: string) => Promise<void> } = {}): Promise<void> {
  const unlink = opts.unlink ?? ((f: string) => fsp.unlink(f));
  return retryFs(() => unlink(file), opts);
}
