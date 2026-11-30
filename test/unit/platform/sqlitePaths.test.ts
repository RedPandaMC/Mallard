/**
 * `node:sqlite` takes a plain filesystem path (no URI parsing): a `globalStorageUri` containing spaces,
 * non-ASCII text, `#`, `%20`, `&` or an apostrophe (a user name such as "O'Brien") must open as is, for
 * the store and for the temp copies `openReadOnly` makes. `?` is legal in a POSIX directory name only.
 */
import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { Db } from '../../../src/extension-backend/store/sqlite/Db';
import { openReadOnly } from '../../../src/extension-backend/store/sqlite/openReadOnly';
import { SqliteEventStore } from '../../../src/extension-backend/store/sqlite/SqliteEventStore';
import { removeDir, tempDir } from '../store/sqlite/helpers';
import { ev } from '../store/sqlite/storeContract';

const NAMES = [
  "O'Brien & Sons #1 100%25 %20 ü 日本",
  ...(process.platform === 'win32' ? [] : ['what? file:x']),
];

describe('sqlite with hostile characters in the storage path', () => {
  let root: string;
  beforeEach(async () => {
    root = await tempDir();
  });
  afterEach(async () => {
    await removeDir(root);
  });

  for (const name of NAMES) {
    it(`the store opens, writes and reopens under "${name}"`, async () => {
      const dir = path.join(root, name, 'globalStorage');
      const store = await SqliteEventStore.open(dir);
      await store.insert([ev({ id: 'a' })]);
      await store.close();
      assert.ok(fs.existsSync(path.join(dir, 'events.sqlite')), 'the file is where the path says, not at a URI-decoded name');
      assert.deepEqual(fs.readdirSync(path.join(root)), [name], 'nothing was created at a decoded or truncated path');
      const again = await SqliteEventStore.open(dir);
      assert.equal((await again.insert([ev({ id: 'a' })])).inserted, 0, 'the first row is still there');
      await again.close();
    });

    it(`openReadOnly reads it directly, and through a VACUUM INTO snapshot and a file copy, under "${name}"`, () => {
      const dir = path.join(root, name);
      fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
      const file = path.join(dir, 'spans.db');
      const db = Db.open(file);
      db.exec("CREATE TABLE spans(id TEXT); INSERT INTO spans VALUES ('x')");
      db.close();
      const count = (h: { db: Db }): number => Number(h.db.get('SELECT count(*) AS c FROM spans')!['c']);
      const direct = openReadOnly(file, { tmpDir: path.join(dir, 'tmp') });
      assert.equal(direct.mode, 'direct');
      assert.equal(count(direct), 1);
      direct.close();
      const snapshot = openReadOnly(file, { tmpDir: path.join(dir, 'tmp'), probe: (_d, stage) => { if (stage === 'direct') throw new Error('x'); } });
      assert.equal(snapshot.mode, 'snapshot');
      assert.equal(count(snapshot), 1);
      snapshot.close();
      const copy = openReadOnly(file, { tmpDir: path.join(dir, 'tmp'), probe: (_d, stage) => { if (stage !== 'copy') throw new Error('x'); } });
      assert.equal(copy.mode, 'copy');
      assert.equal(count(copy), 1);
      copy.close();
      assert.deepEqual(fs.readdirSync(path.join(dir, 'tmp')), [], 'the temp copies are gone');
    });
  }
});
