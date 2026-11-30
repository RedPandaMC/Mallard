/**
 * What to do with the DuckDB file an older Mallard left behind
 * (`events.duckdb` and its `.wal`). History does not carry over: the SQLite
 * store rebuilds from the logs. The old file is left alone on the FIRST
 * activation that finds it next to a working SQLite store (a downgrade stays
 * possible for one session) and deleted on the NEXT one.
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import { unlinkWithRetry } from '../util/fsRetry';
import { defaultLogger, Logger } from '../util/logger';

/** `globalState` flag: the legacy file was found on an earlier activation. */
export const LEGACY_SEEN_KEY = 'mallard.legacyDuckdb.seen';

export const LEGACY_DATABASE_FILES = ['events.duckdb', 'events.duckdb.wal'] as const;

export interface LegacyDatabaseDeps {
  storageDir: string;
  globalState: { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> };
  logger?: Logger;
}

export type LegacyDatabaseOutcome = 'absent' | 'kept' | 'deleted';

/** Delete the legacy files. Returns the names removed; a file that is already gone is not an error. */
export async function deleteLegacyDatabaseFiles(storageDir: string, logger: Logger = defaultLogger): Promise<string[]> {
  const removed: string[] = [];
  for (const name of LEGACY_DATABASE_FILES) {
    try {
      await unlinkWithRetry(path.join(storageDir, name));
      removed.push(name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('legacy', `could not delete ${name}`, err);
    }
  }
  return removed;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Call it once per activation, after the SQLite store opened. First sighting:
 * remember it and keep the file. A later activation: delete it.
 */
export async function handleLegacyDatabase(deps: LegacyDatabaseDeps): Promise<LegacyDatabaseOutcome> {
  const { storageDir, globalState, logger = defaultLogger } = deps;
  let found = false;
  for (const name of LEGACY_DATABASE_FILES) found ||= await exists(path.join(storageDir, name));
  if (!found) return 'absent';

  if (globalState.get<boolean>(LEGACY_SEEN_KEY) !== true) {
    await globalState.update(LEGACY_SEEN_KEY, true);
    logger.info('legacy', 'found the old events.duckdb; it is left in place for this session and removed at the next start');
    return 'kept';
  }
  const removed = await deleteLegacyDatabaseFiles(storageDir, logger);
  // Forget the sighting only when nothing is left, so a file that could not be deleted is retried next time.
  let left = false;
  for (const name of LEGACY_DATABASE_FILES) left ||= await exists(path.join(storageDir, name));
  if (!left) await globalState.update(LEGACY_SEEN_KEY, undefined);
  logger.info('legacy', `removed the old ${removed.join(', ') || 'database files'}`);
  return 'deleted';
}
