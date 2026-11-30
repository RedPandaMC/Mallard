/**
 * Windows refuses to rename or delete a file another process has open (EPERM/EBUSY/EACCES), and
 * such a lock clears within milliseconds. These tests inject those errors, so they run anywhere.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  isTransientFsError,
  renameWithRetry,
  retryFs,
  retryFsSync,
  unlinkWithRetry,
} from '../../../src/extension-backend/util/fsRetry';
import { deleteLegacyDatabaseFiles } from '../../../src/extension-backend/app/legacyDatabase';
import { deleteDatabaseFiles } from '../../../src/extension-backend/app/startupFailure';
import { JsonFileStore } from '../../../src/extension-backend/util/JsonFileStore';
import type { Logger } from '../../../src/extension-backend/util/logger';

const fsError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated`), { code });

/** An operation that fails with `code` this many times, then succeeds. */
function flaky<T>(code: string, failures: number, value: T): { op: () => T; calls: () => number } {
  let calls = 0;
  return {
    op: () => {
      calls++;
      if (calls <= failures) throw fsError(code);
      return value;
    },
    calls: () => calls,
  };
}

const quietLogger = (warnings: string[] = []): Logger => ({
  debug: () => undefined,
  info: () => undefined,
  warn: (_scope: string, message: string) => {
    warnings.push(message);
  },
  error: () => undefined,
}) as unknown as Logger;

describe('isTransientFsError', () => {
  it('is true for the lock-style codes, false for real answers and non-errors', () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE']) assert.ok(isTransientFsError(fsError(code)), code);
    for (const code of ['ENOENT', 'ENOSPC', 'EEXIST', 'EROFS']) assert.ok(!isTransientFsError(fsError(code)), code);
    assert.ok(!isTransientFsError(new Error('no code')));
    assert.ok(!isTransientFsError('EPERM'));
    assert.ok(!isTransientFsError(undefined));
  });
});

describe('retryFsSync / retryFs', () => {
  it('retries a transient error with a doubling delay, then returns the value', () => {
    const sleeps: number[] = [];
    const f = flaky('EBUSY', 3, 'done');
    assert.strictEqual(retryFsSync(f.op, { sleep: (ms) => sleeps.push(ms), delayMs: 10 }), 'done');
    assert.strictEqual(f.calls(), 4);
    assert.deepStrictEqual(sleeps, [10, 20, 40]);
  });

  it('gives up after the attempt budget and rethrows the original error', () => {
    const f = flaky('EPERM', 99, 'never');
    assert.throws(() => retryFsSync(f.op, { sleep: () => undefined, attempts: 3 }), { code: 'EPERM' });
    assert.strictEqual(f.calls(), 3);
  });

  it('does not retry a non-transient error', () => {
    const f = flaky('ENOSPC', 99, 'never');
    assert.throws(() => retryFsSync(f.op, { sleep: () => assert.fail('must not sleep') }), { code: 'ENOSPC' });
    assert.strictEqual(f.calls(), 1);
  });

  it('really sleeps (blocking) by default and still succeeds', () => {
    const f = flaky('EACCES', 1, 7);
    const started = Date.now();
    assert.strictEqual(retryFsSync(f.op, { delayMs: 20 }), 7);
    assert.ok(Date.now() - started >= 15, 'waited before the second attempt');
  });

  it('the async variant has the same contract', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await retryFs(
      async () => {
        calls++;
        if (calls < 3) throw fsError('EMFILE');
        return 'ok';
      },
      { sleepAsync: async (ms) => void sleeps.push(ms), delayMs: 5 },
    );
    assert.strictEqual(result, 'ok');
    assert.deepStrictEqual(sleeps, [5, 10]);
    await assert.rejects(retryFs(async () => { throw fsError('ENOENT'); }, { sleepAsync: async () => assert.fail('no sleep') }), { code: 'ENOENT' });
    await assert.rejects(retryFs(async () => { throw fsError('EPERM'); }, { sleepAsync: async () => undefined, attempts: 2 }), { code: 'EPERM' });
  });

  it('the async variant sleeps on a real timer by default', async () => {
    let calls = 0;
    const started = Date.now();
    await retryFs(async () => { if (++calls < 2) throw fsError('EBUSY'); }, { delayMs: 20 });
    assert.ok(Date.now() - started >= 15);
  });
});

describe('renameWithRetry / unlinkWithRetry', () => {
  it('renameWithRetry survives a target that is briefly locked', () => {
    let calls = 0;
    const seen: string[] = [];
    renameWithRetry('a.tmp', 'a.json', {
      sleep: () => undefined,
      rename: (from, to) => {
        if (++calls < 3) throw fsError('EPERM');
        seen.push(`${String(from)}->${String(to)}`);
      },
    });
    assert.deepStrictEqual(seen, ['a.tmp->a.json']);
  });

  it('renameWithRetry uses the real rename by default', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mallard-rename-'));
    try {
      fs.writeFileSync(path.join(dir, 'a'), 'x');
      renameWithRetry(path.join(dir, 'a'), path.join(dir, 'b'));
      assert.strictEqual(fs.readFileSync(path.join(dir, 'b'), 'utf8'), 'x');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unlinkWithRetry survives EBUSY, and by default removes a real file', async () => {
    let calls = 0;
    await unlinkWithRetry('x', {
      sleepAsync: async () => undefined,
      unlink: async () => {
        if (++calls < 3) throw fsError('EBUSY');
      },
    });
    assert.strictEqual(calls, 3);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mallard-unlink-'));
    try {
      const file = path.join(dir, 'f');
      fs.writeFileSync(file, '');
      await unlinkWithRetry(file);
      assert.ok(!fs.existsSync(file));
      await assert.rejects(unlinkWithRetry(file), { code: 'ENOENT' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('JsonFileStore atomic write on a filesystem that blocks the rename', () => {
  function tmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'mallard-jfs-'));
  }

  it('retries EPERM/EBUSY over an existing file and still persists the new content', () => {
    const dir = tmpDir();
    try {
      let attempts = 0;
      const store = new JsonFileStore<{ n: number }>(dir, 'state.json', quietLogger(), {
        retry: { sleep: () => undefined },
        rename: (from, to) => {
          if (++attempts <= 2) throw fsError(attempts === 1 ? 'EPERM' : 'EBUSY');
          fs.renameSync(from, to);
        },
      });
      assert.ok(store.write({ n: 1 }));
      assert.deepStrictEqual(store.read(), { n: 1 });
      assert.strictEqual(attempts, 3);
      assert.deepStrictEqual(fs.readdirSync(dir), ['state.json'], 'no temp file is left behind');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a lock that never clears is a logged warning, not a throw, and cleans up the temp file', () => {
    const dir = tmpDir();
    try {
      const warnings: string[] = [];
      const store = new JsonFileStore<{ n: number }>(dir, 'state.json', quietLogger(warnings), {
        retry: { sleep: () => undefined, attempts: 3 },
        rename: () => {
          throw fsError('EBUSY');
        },
      });
      assert.strictEqual(store.write({ n: 1 }), undefined);
      assert.strictEqual(warnings.length, 1);
      assert.deepStrictEqual(fs.readdirSync(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('deleting the database files while another window still has them open (Windows EBUSY/EPERM)', () => {
  // The CommonJS module's `promises` object: the code under test calls `fs.promises.unlink` through it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const rawPromises = (require('fs') as { promises: { unlink: (file: string) => Promise<void> } }).promises;

  async function withLockedUnlinks<T>(failuresPerFile: number, body: () => Promise<T>): Promise<{ result: T; attempts: Map<string, number> }> {
    const real = rawPromises.unlink;
    const attempts = new Map<string, number>();
    rawPromises.unlink = async (file: string): Promise<void> => {
      const n = (attempts.get(file) ?? 0) + 1;
      attempts.set(file, n);
      if (n <= failuresPerFile) throw fsError(n % 2 ? 'EPERM' : 'EBUSY');
      return real(file);
    };
    try {
      return { result: await body(), attempts };
    } finally {
      rawPromises.unlink = real;
    }
  }

  function dirWith(...names: string[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mallard-locked-'));
    for (const n of names) fs.writeFileSync(path.join(dir, n), '');
    return dir;
  }

  it('Reset Mallard Data removes events.sqlite, -wal and -shm once the lock clears', async () => {
    const dir = dirWith('events.sqlite', 'events.sqlite-wal', 'events.sqlite-shm');
    try {
      const { result, attempts } = await withLockedUnlinks(2, () => deleteDatabaseFiles(dir));
      assert.deepStrictEqual(result, ['events.sqlite', 'events.sqlite-wal', 'events.sqlite-shm']);
      assert.ok([...attempts.values()].every((n) => n === 3));
      assert.deepStrictEqual(fs.readdirSync(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a lock that never clears is skipped with the other files still removed, and reported by omission', async () => {
    const dir = dirWith('events.duckdb', 'events.duckdb.wal');
    try {
      const { result } = await withLockedUnlinks(99, () => deleteLegacyDatabaseFiles(dir, quietLogger()));
      assert.deepStrictEqual(result, [], 'nothing was removed, nothing threw');
      assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['events.duckdb', 'events.duckdb.wal']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
