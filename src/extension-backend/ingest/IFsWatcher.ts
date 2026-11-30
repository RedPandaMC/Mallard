/* c8 ignore next */
import { watch as fsWatch } from 'fs';

export interface IFsWatcher {
  /**
   * `onError` hears the watcher's asynchronous failures (inotify limit reached: ENOSPC/EMFILE; the
   * watched directory deleted on Windows: EPERM; an unreadable subdirectory: EACCES).
   */
  watch(dir: string, callback: () => void, recursive?: boolean, onError?: (err: unknown) => void): { close(): void };
}

export class NodeFsWatcher implements IFsWatcher {
  watch(dir: string, callback: () => void, recursive = false, onError?: (err: unknown) => void): { close(): void } {
    // recursive fs.watch is native on Windows/macOS and supported on Linux
    // since Node 20. Callers catch and retry non-recursively if it throws.
    const handle = fsWatch(dir, { recursive }, callback);
    // Recursive watchers emit 'error' events (e.g. EACCES on unreadable
    // subdirs like systemd-private-* under /tmp on Linux). Without a listener
    // these become process-level uncaught exceptions. The listener never
    // rethrows; the caller decides what a failure means (the polling interval
    // and the flat-watch fallback cover the gap).
    handle.on?.('error', (err: unknown) => onError?.(err));
    return handle;
  }
}

export class NoopFsWatcher implements IFsWatcher {
  watch(_dir: string, _callback: () => void, _recursive?: boolean, _onError?: (err: unknown) => void): { close(): void } {
    return { close() {} };
  }
  /* c8 ignore next */
}
