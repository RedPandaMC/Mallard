/* c8 ignore next */
import { promises as fsp } from 'fs';
import { currentRepo } from './repoResolver';
import { activeBranch } from '../util/repo';
import { activeLanguage } from '../util/editor';
import type { ParseContext, RowSource } from './otelParse';
import type { IngestState, RawEvent } from '../domain/contracts';
import type { ConnectorStatus, DiscoverResult, LogConnector } from './LogConnector';
import type { SetupRequirement } from './SetupRequirement';
import { IFsWatcher, NodeFsWatcher } from './IFsWatcher';
import { expandGlobs } from './expandGlobs';
import { runTail } from './ndjsonTail';
import type { TailBatch } from './ndjsonTail';
import { openReadOnly } from '../store/sqlite/openReadOnly';
import { defaultLogger, Logger } from '../util/logger';

const DEBOUNCE_MS = 1_500;

/** Rows mapped per `insert` while reading a SQLite span database. */
const SQLITE_BATCH_ROWS = 500;

/**
 * How far back an event timestamp may lag wall-clock and still count as
 * "live" (eligible for heuristic active-editor repo/branch attribution).
 * Guards against late-flushed old log lines being blamed on whatever repo is
 * focused right now.
 */
export const LIVE_WINDOW_MS = 5 * 60_000;

/** What a connector needs from the store: insert rows, remember how far each file was read. */
export interface IngestSink {
  insert(events: RawEvent[]): Promise<{ fresh: RawEvent[] }>;
  /** Called when a pass ends: whatever the sink held back (new rows to announce) goes out now. */
  flush?(): void;
  listIngestState(): Promise<IngestState[]>;
  setIngestState(state: IngestState): Promise<void>;
}

/** A discovered target is "empty" when it points at nothing on disk. */
function isEmptyTarget(t: DiscoverResult): boolean {
  return 'kind' in t ? !t.dbPath : t.globs.length === 0;
}

/** Size and newest mtime of a SQLite database together with its write-ahead log, or undefined when it does not exist. */
async function sqliteStamp(dbPath: string): Promise<{ size: number; mtimeMs: number } | undefined> {
  let main;
  try {
    main = await fsp.stat(dbPath);
  } catch {
    return undefined;
  }
  let size = main.size;
  let mtimeMs = main.mtimeMs;
  try {
    const wal = await fsp.stat(`${dbPath}-wal`);
    size += wal.size;
    mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
  } catch {
    // No write-ahead log: the main file is everything.
  }
  return { size, mtimeMs };
}

export abstract class BaseFileConnector implements LogConnector {
  abstract readonly id: string;
  abstract readonly displayName: string;

  /** Discover the ingest target (NDJSON globs or a SQLite DB) for this connector. */
  protected abstract discover(): Promise<DiscoverResult>;

  /**
   * Map one parsed log line (or SQLite row) to a stored row, or null to skip.
   * `src` says which file and byte offset an NDJSON line came from.
   */
  protected abstract mapRow(row: Record<string, unknown>, ctx: ParseContext, src?: RowSource): RawEvent | null;

  /**
   * Optional: combine two rows sharing an id within one batch (e.g. a streamed
   * message logged as several lines). Without it the store keeps the first
   * occurrence; a later pass is the store's job (its guarded upsert).
   */
  protected mergeDuplicate?(kept: RawEvent, incoming: RawEvent): RawEvent;

  /** Optional cheap test on the raw bytes of an NDJSON line: lines it rejects are never parsed. */
  protected linePrefilter(): ((line: Buffer) => boolean) | undefined {
    return undefined;
  }

  protected logPaths: string[] = [];
  protected searchedDirs_: string[] = [];

  private status: ConnectorStatus = 'idle';
  private eventsSeenEver = false;
  /** Active watchers keyed by watched directory, so repeated start() calls reuse them. */
  private watchers = new Map<string, { close(): void }>();
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private currentTarget: DiscoverResult | undefined;
  private ingestRunning = false;
  private rerunQueued = false;
  /** Files (and databases) that failed to open: reported once, until they read fine again. */
  private readonly unreadable = new Set<string>();

  constructor(
    protected readonly sink: IngestSink,
    private readonly fsWatcher: IFsWatcher = new NodeFsWatcher(),
    protected readonly logger: Logger = defaultLogger,
  ) {}

  /**
   * Discover and ingest, then watch for changes. UsageService calls this on
   * every refresh, so it is idempotent: watchers are reconciled against the
   * discovered roots rather than added again, and status only reads
   * 'loading' for the first pass.
   */
  async start(): Promise<void> {
    const target = await this.discover();
    this.searchedDirs_ = target.searchedDirs;
    if (isEmptyTarget(target)) {
      this.status = 'empty';
      this.currentTarget = undefined;
      this.watchDirs([]);
      this.scheduleRediscovery();
      return;
    }
    clearTimeout(this.rediscoverTimer);
    this.rediscoverTimer = undefined;
    this.currentTarget = target;
    if (this.status === 'idle') this.status = 'loading';
    await this.runIngest(target);
    this.watchDirs(target.allowedRoots);
  }

  /**
   * Nothing to watch yet (a tool's log folder that does not exist until its first run): look again soon, so the
   * first session after install shows up in seconds rather than at the next refresh (minutes).
   */
  protected rediscoverMs = 30_000;
  private rediscoverTimer: NodeJS.Timeout | undefined;
  private scheduleRediscovery(): void {
    if (this.rediscoverTimer) return;
    this.rediscoverTimer = setTimeout(() => {
      this.rediscoverTimer = undefined;
      this.start().catch((err: unknown) => this.logger.warn(this.id, 'looking for logs again failed', err));
    }, this.rediscoverMs);
    this.rediscoverTimer.unref?.();
  }

  /**
   * Run one ingest pass, coalescing concurrent triggers: while a pass is in
   * flight (initial start, watcher debounce, and interval refresh can all
   * overlap), later triggers queue exactly one re-run instead of racing the
   * per-file read state.
   */
  protected async runIngest(target: DiscoverResult): Promise<void> {
    if (this.ingestRunning) {
      this.rerunQueued = true;
      return;
    }
    this.ingestRunning = true;
    try {
      do {
        this.rerunQueued = false;
        await this.ingestOnce(target);
      } while (this.rerunQueued);
    } finally {
      this.ingestRunning = false;
    }
  }

  /**
   * One pass over the target. Each file is read from where its `ingest_state`
   * row says the last pass stopped; the row is written only after that file's
   * batches are inserted, so a failure re-reads (ids dedupe) and never skips.
   * A file that fails does not stop the others.
   */
  private async ingestOnce(target: DiscoverResult): Promise<void> {
    let failed = false;
    try {
      const states = new Map((await this.sink.listIngestState()).map((s) => [s.file, s]));
      if ('kind' in target) {
        await this.ingestSqlite(target.dbPath, target.query, states);
      } else {
        for (const file of await expandGlobs(target.globs)) {
          try {
            await this.ingestFile(file, states);
          } catch (err) {
            failed = true;
            this.logger.warn(this.id, `ingest error in ${file}`, err);
          }
        }
      }
    } catch (err) {
      failed = true;
      this.logger.warn(this.id, 'ingest error', err);
    }
    this.sink.flush?.();
    this.status = failed ? 'error' : this.eventsSeenEver ? 'ok' : 'empty';
  }

  private async ingestFile(file: string, states: Map<string, IngestState>): Promise<void> {
    const prior = states.get(file);
    const ctx = await this.buildContext(prior !== undefined);
    let mapped = 0;
    const prefilter = this.linePrefilter();
    const result = await runTail(
      file,
      prior,
      { ...(prefilter ? { prefilter } : {}), errorMemo: this.unreadable },
      async (batch) => {
        const events = this.mapBatch(batch, ctx, file);
        if (events.length === 0) return;
        mapped += events.length;
        await this.sink.insert(events);
      },
    );
    if (result.status === 'unreadable') {
      if (result.firstReport) this.logger.warn(this.id, `cannot read ${file} (${result.code}): ${result.message}`);
      return;
    }
    // A file that vanished is not an error: it is simply not there.
    if (result.status === 'missing') return;
    if (mapped > 0) this.eventsSeenEver = true;
    if (result.restarted) this.logger.debug(this.id, `${file} was rewritten (${result.restartReason}); re-read from the start`);
    if (!result.unchanged) {
      const next: IngestState = { file, ...result.state };
      await this.sink.setIngestState(next);
      states.set(file, next);
    }
  }

  private mapBatch(batch: TailBatch, ctx: ParseContext, file: string): RawEvent[] {
    const out: RawEvent[] = [];
    const indexById = new Map<string, number>();
    for (const line of batch) {
      const ev = this.mapRow(line.value, ctx, { file, lineStartOffset: line.lineStartOffset });
      if (ev === null) continue;
      this.collect(out, indexById, ev);
    }
    return out;
  }

  /** Append `ev`, or merge it into the earlier row of the same id when the connector knows how. */
  private collect(out: RawEvent[], indexById: Map<string, number>, ev: RawEvent): void {
    const at = indexById.get(ev.id);
    if (this.mergeDuplicate !== undefined && at !== undefined) {
      out[at] = this.mergeDuplicate(out[at]!, ev);
      return;
    }
    if (this.mergeDuplicate !== undefined) indexById.set(ev.id, out.length);
    out.push(ev);
  }

  /**
   * Read a SQLite span database (opened read-only: Copilot owns it and may be
   * writing it). Unchanged since the last pass (size and mtime of the file plus
   * its WAL): skipped. Failing to open or read it is logged once and never throws.
   */
  private async ingestSqlite(dbPath: string, query: string, states: Map<string, IngestState>): Promise<void> {
    const stamp = await sqliteStamp(dbPath);
    if (stamp === undefined) return;
    const prior = states.get(dbPath);
    if (prior !== undefined && prior.size === stamp.size && Math.floor(prior.mtimeMs) === Math.floor(stamp.mtimeMs)) return;

    let mapped = 0;
    try {
      const handle = openReadOnly(dbPath);
      try {
        const ctx = await this.buildContext(prior !== undefined);
        const stmt = handle.db.prepareFresh(query);
        // INTEGER columns (nanosecond epochs) exceed 2^53: read them as bigints.
        stmt.setReadBigInts(true);
        let out: RawEvent[] = [];
        let indexById = new Map<string, number>();
        const flush = async (): Promise<void> => {
          if (out.length === 0) return;
          const rows = out;
          out = [];
          indexById = new Map();
          mapped += rows.length;
          await this.sink.insert(rows);
        };
        for (const row of stmt.iterate()) {
          const ev = this.mapRow(row, ctx);
          if (ev !== null) this.collect(out, indexById, ev);
          if (out.length >= SQLITE_BATCH_ROWS) await flush();
        }
        await flush();
      } finally {
        handle.close();
      }
    } catch (err) {
      if (!this.unreadable.has(dbPath)) {
        this.unreadable.add(dbPath);
        this.logger.warn(this.id, `cannot read ${dbPath}`, err);
      }
      return;
    }
    this.unreadable.delete(dbPath);
    if (mapped > 0) this.eventsSeenEver = true;
    const next: IngestState = { file: dbPath, size: stamp.size, mtimeMs: stamp.mtimeMs, byteOffset: 0, headHash: 'sqlite' };
    await this.sink.setIngestState(next);
    states.set(dbPath, next);
  }

  /**
   * Build the ParseContext for one file of an ingest run. Subclasses may
   * override to add connector-specific fields.
   *
   * `live` is "this file already has an `ingest_state` row": the steady state.
   * A first read (a fresh store, a post-clear re-ingest, a file seen for the
   * first time) is a backfill even when its timestamps are recent, so nothing
   * in it is live and no heuristic attribution applies. Within a live file only
   * rows from the last {@link LIVE_WINDOW_MS} are.
   */
  protected async buildContext(live: boolean): Promise<ParseContext> {
    const repo = currentRepo();
    const branch = activeBranch();
    const language = activeLanguage();
    const now = Date.now();
    const liveThresholdMs = live ? now - LIVE_WINDOW_MS : undefined;
    return {
      now,
      /* c8 ignore next */
      ...(repo !== undefined ? { repo } : {}),
      /* c8 ignore next */
      ...(branch !== undefined ? { branch } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(liveThresholdMs !== undefined ? { liveThresholdMs } : {}),
    };
  }

  private watchDirs(roots: string[]): void {
    const dirs = new Set(roots);
    for (const [dir, w] of this.watchers) {
      if (dirs.has(dir)) continue;
      try { w.close(); } catch { /* ignore */ }
      this.watchers.delete(dir);
    }
    for (const dir of dirs) {
      if (this.watchers.has(dir)) continue;
      // Recursive: session files live in nested subdirectories (Claude Code
      // writes projects/<workspace>/<session>.jsonl, Copilot logs are per-window
      // trees) and non-recursive fs.watch on the root misses writes inside them.
      const onError = (err: unknown): void => this.watcherFailed(dir, err);
      try {
        this.watchers.set(dir, this.fsWatcher.watch(dir, () => this.scheduleReparse(), true, onError));
        continue;
      } catch (err) {
        this.logger.debug(this.id, `recursive fs.watch failed for ${dir}, retrying flat`, err);
      }
      try {
        this.watchers.set(dir, this.fsWatcher.watch(dir, () => this.scheduleReparse(), false, onError));
      } catch (err) {
        // fs.watch unavailable — fall back to UsageService interval polling.
        this.noteWatchUnavailable(dir, err);
      }
    }
  }

  /** Directories whose watch failure has been reported (once each, not on every refresh). */
  private readonly watchWarned = new Set<string>();

  /**
   * A watcher failed after it was created. An unreadable subdirectory (EACCES) is routine and the
   * watcher carries on; anything else (the inotify watch limit, a Windows directory that was
   * deleted or renamed under the watch) leaves it dead, so it is dropped and the next refresh
   * creates a fresh one. Until then the refresh interval polls.
   */
  private watcherFailed(dir: string, err: unknown): void {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'EACCES') {
      this.logger.debug(this.id, `fs.watch cannot read part of ${dir}`, err);
      return;
    }
    const dead = this.watchers.get(dir);
    this.watchers.delete(dir);
    try { dead?.close(); } catch { /* ignore */ }
    this.noteWatchUnavailable(dir, err);
  }

  /** Why live updates are off for `dir`: loudly once when it is a resource limit the user can raise, quietly otherwise. */
  private noteWatchUnavailable(dir: string, err: unknown): void {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if ((code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE') && !this.watchWarned.has(dir)) {
      this.watchWarned.add(dir);
      this.logger.warn(
        this.id,
        `cannot watch ${dir} for changes (${code}: the system limit on file watchers is reached); usage updates on the refresh interval instead. ` +
          'On Linux, raise fs.inotify.max_user_watches.',
        err,
      );
      return;
    }
    this.logger.debug(this.id, `fs.watch unavailable for ${dir}; relying on interval polling`, err);
  }

  private scheduleReparse(): void {
    if (!this.currentTarget) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      // Read the target when the timer fires: a refresh may have re-discovered it.
      const target = this.currentTarget;
      if (target) void this.runIngest(target);
    }, DEBOUNCE_MS);
  }

  dispose(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    clearTimeout(this.rediscoverTimer);
    this.rediscoverTimer = undefined;
    for (const w of this.watchers.values()) {
      try { w.close(); } catch { /* ignore */ }
    }
    this.watchers.clear();
  }

  abstract readonly capabilities: import('./LogConnector').ConnectorCapabilities;

  getStatus(): ConnectorStatus { return this.status; }
  getLogPaths(): string[] { return this.logPaths.slice(); }
  getSearchedDirs(): string[] { return this.searchedDirs_.slice(); }
  /** No external prerequisites by default; connectors override to declare them. */
  getSetupRequirements(): SetupRequirement[] { return []; }
  /* c8 ignore next */
}
