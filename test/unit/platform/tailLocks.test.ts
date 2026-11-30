/**
 * What the tailer reports when the OS refuses to open a log another process is using, or the process
 * is out of file descriptors: the file is "unreadable" (reported once, retried on the next pass) and
 * the ingest carries on with the other files. Faults are injected, so this runs on any platform.
 */
import { strict as assert } from 'assert';
import { runTail } from '../../../src/extension-backend/ingest/ndjsonTail';
import type { TailFs } from '../../../src/extension-backend/ingest/ndjsonTail';

const fsError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated`), { code });

const failingOpen = (code: string): TailFs => ({
  stat: async () => ({ size: 10, mtimeMs: 1, isFile: () => true }),
  open: async () => {
    throw fsError(code);
  },
});

describe('ndjsonTail: a log the OS will not open right now', () => {
  for (const code of ['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']) {
    it(`${code} is "unreadable", reported once per file, and clears once the file opens again`, async () => {
      const memo = new Set<string>();
      const first = await runTail('C:\\logs\\a.jsonl', undefined, { fs: failingOpen(code), errorMemo: memo }, () => undefined);
      assert.ok(first.status === 'unreadable' && first.code === code && first.firstReport);
      const second = await runTail('C:\\logs\\a.jsonl', undefined, { fs: failingOpen(code), errorMemo: memo }, () => undefined);
      assert.ok(second.status === 'unreadable' && !second.firstReport, 'the same failure is not reported again');
      const emptyFile: TailFs = {
        stat: async () => ({ size: 0, mtimeMs: 1, isFile: () => true }),
        open: async () => ({ stat: async () => ({ size: 0, mtimeMs: 1 }), read: async () => ({ bytesRead: 0 }), close: async () => undefined }),
      };
      const healed = await runTail('C:\\logs\\a.jsonl', undefined, { fs: emptyFile, errorMemo: memo }, () => undefined);
      assert.equal(healed.status, 'ok');
      assert.equal(memo.size, 0);
    });
  }

  it('a file deleted between the directory listing and the open (ENOENT, ENOTDIR) is simply missing', async () => {
    for (const code of ['ENOENT', 'ENOTDIR']) {
      const r = await runTail('x', undefined, { fs: failingOpen(code) }, () => undefined);
      assert.equal(r.status, 'missing');
    }
  });
});
