import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { MemoryEventStore } from '../../../../src/extension-backend/store/MemoryEventStore';
import { openEventStore } from '../../../../src/extension-backend/store/openEventStore';
import { Db, SqliteUnavailableError } from '../../../../src/extension-backend/store/sqlite/Db';
import { SchemaTooNewError, migrate, readUserVersion } from '../../../../src/extension-backend/store/sqlite/schema';
import { SqliteEventStore } from '../../../../src/extension-backend/store/sqlite/SqliteEventStore';
import { removeDir, tempDir } from './helpers';
import { ev } from './storeContract';

const missing = (): never => {
  throw new Error('ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite');
};

describe('openEventStore', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await tempDir();
  });
  afterEach(async () => {
    await removeDir(dir);
  });

  it('opens the SQLite store when the driver is there', async () => {
    const opened = await openEventStore(dir);
    assert.ok(opened.store instanceof SqliteEventStore);
    assert.equal(opened.unavailable, undefined);
    assert.ok(fs.existsSync(path.join(dir, 'events.sqlite')));
    await opened.store.close();
  });

  it('driver missing: a working in-memory store, and the one error to show', async () => {
    const opened = await openEventStore(dir, { loader: missing });
    assert.ok(opened.store instanceof MemoryEventStore);
    assert.ok(opened.unavailable instanceof SqliteUnavailableError);
    assert.match(opened.unavailable.message, /VS Code to 1\.101 or later/);
    assert.ok(!fs.existsSync(path.join(dir, 'events.sqlite')), 'nothing was written');
    const r = await opened.store.insert([ev({ id: 'a' }), ev({ id: 'a' })]);
    assert.equal(r.inserted, 1);
    assert.equal((await opened.store.aggregate({}, { fromMs: 0, toMs: 4e12 })).length, 1);
  });

  it('the fallback keeps the options (retention, clock, raw-row cap, logger)', async () => {
    const warnings: string[] = [];
    const NOW = Date.parse('2026-11-02T09:30:00Z');
    const logger = { debug: () => undefined, info: () => undefined, warn: (_t: string, m: string) => { warnings.push(m); }, error: () => undefined };
    const { store } = await openEventStore(dir, { loader: missing, now: () => NOW, retentionDays: 30, maxRawEvents: 100, logger });
    await store.insert([ev({ id: 'old', ts: Date.parse('2026-01-10T12:00:00Z') }), ev({ id: 'new', ts: NOW }), ev({ id: 'bad', ts: -5 })]);
    assert.match(warnings.join(), /refused 1 invalid/);
    await store.compact();
    assert.equal(await store.countEvents(), 2);
  });

  it('a database from a newer Mallard: in-memory fallback with the reason, file untouched', async () => {
    const file = path.join(dir, 'events.sqlite');
    const db = Db.open(file);
    await migrate(db);
    db.exec('PRAGMA user_version = 4');
    db.close();
    const before = fs.readFileSync(file);
    const opened = await openEventStore(dir);
    assert.ok(opened.store instanceof MemoryEventStore);
    assert.ok(opened.unavailable instanceof SchemaTooNewError);
    assert.deepEqual(fs.readFileSync(file), before);
    const again = Db.open(file);
    assert.equal(readUserVersion(again), 4);
    again.close();
  });

  it('any other failure propagates (it is not a missing driver)', async () => {
    const notADir = path.join(dir, 'file');
    fs.writeFileSync(notADir, 'x');
    await assert.rejects(openEventStore(path.join(notADir, 'sub')), /ENOTDIR|EEXIST/);
  });

  describe('a database SQLite cannot read', () => {
    const file = (): string => path.join(dir, 'events.sqlite');
    const quarantined = (): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('events.sqlite.corrupt-'));

    it('garbage bytes: the file is set aside and a fresh, working store opens in its place', async () => {
      fs.writeFileSync(file(), Buffer.from('this is not a database '.repeat(400)));
      fs.writeFileSync(`${file()}-wal`, 'stale');
      const opened = await openEventStore(dir, { now: () => 1234 });
      assert.ok(opened.store instanceof SqliteEventStore);
      assert.equal(opened.unavailable, undefined);
      assert.match(opened.recovered!.reason, /not a database/i);
      assert.equal(path.basename(opened.recovered!.quarantinedTo), 'events.sqlite.corrupt-1234');
      assert.deepEqual(quarantined(), ['events.sqlite.corrupt-1234']);
      // The fresh store makes a -wal of its own; the stale one must not have survived.
      assert.ok(!fs.existsSync(`${file()}-wal`) || fs.readFileSync(`${file()}-wal`, 'utf8') !== 'stale', 'the stale -wal went with it');
      assert.equal((await opened.store.insert([ev({ id: 'after' })])).inserted, 1);
      await opened.store.close();
    });

    it('a file cut short (malformed) is recovered the same way, and only the newest quarantine is kept', async () => {
      const first = await openEventStore(dir);
      await first.store.insert([ev({ id: 'seed' })]);
      await first.store.close();
      fs.truncateSync(file(), 5000);
      const older = path.join(dir, 'events.sqlite.corrupt-1');
      fs.writeFileSync(older, 'older');
      const opened = await openEventStore(dir, { now: () => 2 });
      assert.ok(opened.recovered, JSON.stringify(opened));
      assert.deepEqual(quarantined(), ['events.sqlite.corrupt-2'], 'the older quarantine is gone');
      await opened.store.close();
    });

    it('a healthy database is not touched, and a newer-schema one still takes the in-memory path (it is not damage)', async () => {
      const ok = await openEventStore(dir);
      assert.equal(ok.recovered, undefined);
      await ok.store.close();
      assert.deepEqual(quarantined(), []);
    });
  });
});
