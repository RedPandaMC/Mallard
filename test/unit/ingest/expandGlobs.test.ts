import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expandGlobs } from '../../../src/extension-backend/ingest/expandGlobs';

describe('expandGlobs', () => {
  let dir: string;
  const slash = (p: string): string => p.replace(/\\/g, '/');
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-glob-'));
    await fs.mkdir(path.join(dir, 'a', 'b'), { recursive: true });
    await fs.mkdir(path.join(dir, 'c'));
    for (const f of ['top.jsonl', 'top.txt', 'a/one.jsonl', 'a/b/two.jsonl', 'a/b/two.log', 'c/three.jsonl']) {
      await fs.writeFile(path.join(dir, f), '{}\n');
    }
    await fs.mkdir(path.join(dir, 'dir.jsonl')); // a directory with a matching name is not a file
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const rel = (files: string[]): string[] => files.map((f) => slash(path.relative(dir, f)));

  it('a path without a wildcard is returned as is, whether or not it exists', async () => {
    assert.deepEqual(await expandGlobs([`${slash(dir)}/top.jsonl`, `${slash(dir)}/missing.jsonl`]), [`${slash(dir)}/missing.jsonl`, `${slash(dir)}/top.jsonl`]);
  });

  it('dir/**/*.jsonl matches at every depth, including none, and skips directories and other extensions', async () => {
    assert.deepEqual(rel(await expandGlobs([`${slash(dir)}/**/*.jsonl`])), ['a/b/two.jsonl', 'a/one.jsonl', 'c/three.jsonl', 'top.jsonl']);
  });

  it('dir/*.jsonl matches one level only', async () => {
    assert.deepEqual(rel(await expandGlobs([`${slash(dir)}/*.jsonl`])), ['top.jsonl']);
    assert.deepEqual(rel(await expandGlobs([`${slash(dir)}/a/*.jsonl`])), ['a/one.jsonl']);
  });

  it('a wildcard in a directory segment, a prefix pattern and regex characters in names', async () => {
    assert.deepEqual(rel(await expandGlobs([`${slash(dir)}/*/*.jsonl`])), ['a/one.jsonl', 'c/three.jsonl']);
    assert.deepEqual(rel(await expandGlobs([`${slash(dir)}/to*.jsonl`])), ['top.jsonl']);
    await fs.writeFile(path.join(dir, 'x+y(1).jsonl'), '{}\n');
    assert.deepEqual(rel(await expandGlobs([`${slash(dir)}/x+y(1).jsonl`, `${slash(dir)}/x*.jsonl`])), ['x+y(1).jsonl']);
  });

  it('several patterns are merged without duplicates, sorted', async () => {
    const files = await expandGlobs([`${slash(dir)}/**/*.jsonl`, `${slash(dir)}/a/*.jsonl`]);
    assert.equal(files.length, 4);
    assert.deepEqual(files, [...files].sort());
  });

  it('a directory that does not exist, or cannot be read, yields nothing', async () => {
    assert.deepEqual(await expandGlobs([`${slash(dir)}/nowhere/**/*.jsonl`]), []);
    assert.deepEqual(await expandGlobs([]), []);
  });

  it('a relative pattern is read from the working directory', async () => {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      assert.deepEqual(await expandGlobs(['*.jsonl']), [path.join('top.jsonl')]);
    } finally {
      process.chdir(cwd);
    }
  });

  it('accepts backslashes as separators', async () => {
    assert.deepEqual(rel(await expandGlobs([`${dir}${path.sep}a\\*.jsonl`.replace(/\//g, '\\')])), rel(await expandGlobs([`${slash(dir)}/a/*.jsonl`])));
  });

  it('gives one spelling per file on Windows (a literal pattern and a walked match no longer count twice)', async () => {
    // `walk` joins with the platform separator while a literal pattern keeps the caller's text.
    assert.deepEqual(await expandGlobs(['C:\\logs\\a.jsonl', 'C:/logs/a.jsonl'], '\\'), ['C:/logs/a.jsonl']);
    // POSIX: a backslash is an ordinary filename character and is left alone.
    assert.deepEqual(await expandGlobs(['/logs/a\\b.jsonl'], '/'), ['/logs/a\\b.jsonl']);
  });
});
