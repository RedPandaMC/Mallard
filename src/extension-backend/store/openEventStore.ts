/**
 * The store the extension runs on: SQLite when `node:sqlite` is available, an
 * in-memory fallback when it is not (VS Code older than 1.101, a fork without
 * the module) or when the file was written by a newer Mallard. The fallback
 * result carries the reason, so the wiring shows ONE actionable message and
 * carries on.
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import { MemoryEventStore } from './MemoryEventStore';
import { isCorruptError, SqliteUnavailableError } from './sqlite/Db';
import { SchemaTooNewError } from './sqlite/schema';
import { SqliteEventStore } from './sqlite/SqliteEventStore';
import type { SqliteStoreOptions } from './sqlite/SqliteEventStore';

export type StoreUnavailableError = SqliteUnavailableError | SchemaTooNewError;

/** A damaged database that was set aside so the store could start fresh (it is rebuilt from the logs). */
export interface RecoveredDatabase {
  /** Where the damaged file went. */
  quarantinedTo: string;
  /** What SQLite said about it. */
  reason: string;
}

export type OpenedEventStore =
  | { store: SqliteEventStore; unavailable?: undefined; recovered?: RecoveredDatabase }
  | { store: MemoryEventStore; unavailable: StoreUnavailableError; recovered?: undefined };

const QUARANTINE_PREFIX = 'events.sqlite.corrupt-';

/**
 * Sets a damaged `events.sqlite` (and its -wal/-shm) aside as `events.sqlite.corrupt-<time>`, keeping only the
 * newest such file. Nothing is lost that the logs cannot give back: every row in the database came from a log.
 */
async function quarantine(dir: string, now: number): Promise<string> {
  for (const name of await fs.readdir(dir)) if (name.startsWith(QUARANTINE_PREFIX)) await fs.rm(path.join(dir, name), { force: true });
  const target = path.join(dir, `${QUARANTINE_PREFIX}${now}`);
  await fs.rename(path.join(dir, 'events.sqlite'), target);
  for (const suffix of ['-wal', '-shm']) await fs.rm(path.join(dir, `events.sqlite${suffix}`), { force: true });
  return target;
}

/**
 * Opens `<dir>/events.sqlite` (or ':memory:'); falls back to a
 * {@link MemoryEventStore} on SqliteUnavailableError / SchemaTooNewError. A file SQLite cannot read (garbage,
 * truncated) is set aside and replaced by a fresh one, once, reported in `recovered`: the extension must not
 * refuse to start over a cache. Other errors (disk, permissions) propagate.
 */
export async function openEventStore(dir: string, opts: SqliteStoreOptions = {}): Promise<OpenedEventStore> {
  try {
    return { store: await SqliteEventStore.open(dir, opts) };
  } catch (err) {
    if (isCorruptError(err) && dir !== ':memory:') {
      const reason = err instanceof Error ? err.message : String(err);
      const quarantinedTo = await quarantine(dir, (opts.now ?? Date.now)());
      return { store: await SqliteEventStore.open(dir, opts), recovered: { quarantinedTo, reason } };
    }
    if (err instanceof SqliteUnavailableError || err instanceof SchemaTooNewError) {
      return {
        store: new MemoryEventStore({
          ...(opts.retentionDays !== undefined ? { retentionDays: opts.retentionDays } : {}),
          ...(opts.now ? { now: opts.now } : {}),
          ...(opts.maxRawEvents !== undefined ? { maxRawEvents: opts.maxRawEvents } : {}),
          ...(opts.logger ? { logger: opts.logger } : {}),
        }),
        unavailable: err,
      };
    }
    throw err;
  }
}
