import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  deleteLegacyDatabaseFiles,
  handleLegacyDatabase,
  LEGACY_DATABASE_FILES,
  LEGACY_SEEN_KEY,
} from '../../../src/extension-backend/app/legacyDatabase';
import { makeMemento } from '../helpers';

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'mallard-legacy-'));
}

describe('legacy DuckDB database (events.duckdb)', () => {
  it('names the database and its write-ahead log', () => {
    assert.deepEqual([...LEGACY_DATABASE_FILES], ['events.duckdb', 'events.duckdb.wal']);
  });

  it('does nothing when there is no old database', async () => {
    const dir = await tmpDir();
    const state = makeMemento();
    assert.equal(await handleLegacyDatabase({ storageDir: dir, globalState: state }), 'absent');
    assert.equal(state.updates.length, 0, 'not even a flag is written');
  });

  it('keeps it untouched on the first activation that sees it, and deletes it on the next one', async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, 'events.duckdb'), 'db');
    await fs.writeFile(path.join(dir, 'events.duckdb.wal'), 'wal');
    await fs.writeFile(path.join(dir, 'events.sqlite'), 'new');
    const state = makeMemento();

    assert.equal(await handleLegacyDatabase({ storageDir: dir, globalState: state }), 'kept');
    assert.deepEqual((await fs.readdir(dir)).sort(), ['events.duckdb', 'events.duckdb.wal', 'events.sqlite'], 'first sighting: untouched');
    assert.equal(state.get(LEGACY_SEEN_KEY), true);

    assert.equal(await handleLegacyDatabase({ storageDir: dir, globalState: state }), 'deleted');
    assert.deepEqual(await fs.readdir(dir), ['events.sqlite'], 'only the old files go');
    assert.equal(state.get(LEGACY_SEEN_KEY), undefined, 'the sighting is forgotten once nothing is left');

    assert.equal(await handleLegacyDatabase({ storageDir: dir, globalState: state }), 'absent');
  });

  it('a lone write-ahead log counts too', async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, 'events.duckdb.wal'), 'wal');
    const state = makeMemento();
    assert.equal(await handleLegacyDatabase({ storageDir: dir, globalState: state }), 'kept');
    assert.equal(await handleLegacyDatabase({ storageDir: dir, globalState: state }), 'deleted');
    assert.deepEqual(await fs.readdir(dir), []);
  });

  it('a file that cannot be deleted is reported, remembered, and tried again at the next activation', async () => {
    const dir = await tmpDir();
    await fs.mkdir(path.join(dir, 'events.duckdb')); // unlink() of a directory fails (not ENOENT)
    const state = makeMemento({ [LEGACY_SEEN_KEY]: true });
    const warnings: string[] = [];
    const logger = { debug() {}, info() {}, warn: (_t: string, m: string) => void warnings.push(m), error() {} };
    assert.equal(await handleLegacyDatabase({ storageDir: dir, globalState: state, logger }), 'deleted');
    assert.ok(warnings.some((w) => w.includes('could not delete events.duckdb')), warnings.join('|'));
    assert.equal(state.get(LEGACY_SEEN_KEY), true, 'still flagged: the next activation tries again');
  });

  it('deleteLegacyDatabaseFiles returns the names it removed and tolerates absent files', async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, 'events.duckdb'), 'db');
    assert.deepEqual(await deleteLegacyDatabaseFiles(dir), ['events.duckdb']);
    assert.deepEqual(await deleteLegacyDatabaseFiles(dir), []);
  });
});
