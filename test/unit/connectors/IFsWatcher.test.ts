import { strict as assert } from 'assert';
import type { EventEmitter } from 'events';
import * as os from 'os';
import { NodeFsWatcher, NoopFsWatcher } from '../../../src/extension-backend/ingest/IFsWatcher';

describe('NoopFsWatcher', () => {
  it('watch() returns a handle whose close() does not throw', () => {
    const watcher = new NoopFsWatcher();
    const handle = watcher.watch('/some/dir', () => {});
    assert.doesNotThrow(() => handle.close());
  });

  it('watch() ignores the callback — invoking it has no side effects', () => {
    const watcher = new NoopFsWatcher();
    let called = false;
    const handle = watcher.watch(os.tmpdir(), () => { called = true; });
    assert.equal(called, false);
    handle.close();
  });
});

describe('NodeFsWatcher', () => {
  it('forwards a later watcher error (inotify limit, deleted directory) to onError instead of crashing the process', () => {
    const errors: unknown[] = [];
    const handle = new NodeFsWatcher().watch(os.tmpdir(), () => {}, false, (err) => errors.push(err));
    try {
      const boom = Object.assign(new Error('ENOSPC: System limit for number of file watchers reached'), { code: 'ENOSPC' });
      (handle as unknown as EventEmitter).emit('error', boom);
      assert.deepEqual(errors, [boom]);
    } finally {
      handle.close();
    }
  });

  it('without an onError the same event is swallowed', () => {
    const handle = new NodeFsWatcher().watch(os.tmpdir(), () => {});
    try {
      assert.doesNotThrow(() => (handle as unknown as EventEmitter).emit('error', new Error('EPERM')));
    } finally {
      handle.close();
    }
  });

  it('a directory that does not exist throws at once (callers fall back to polling)', () => {
    assert.throws(() => new NodeFsWatcher().watch(os.tmpdir() + '/mallard-no-such-dir-xyz', () => {}), { code: 'ENOENT' });
  });
});
