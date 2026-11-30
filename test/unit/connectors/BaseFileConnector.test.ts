import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { BaseFileConnector, LIVE_WINDOW_MS } from '../../../src/extension-backend/ingest/BaseFileConnector';
import type { IngestSink } from '../../../src/extension-backend/ingest/BaseFileConnector';
import { IFsWatcher, NoopFsWatcher } from '../../../src/extension-backend/ingest/IFsWatcher';
import type { DiscoverResult } from '../../../src/extension-backend/ingest/LogConnector';
import type { ParseContext, RowSource } from '../../../src/extension-backend/ingest/otelParse';
import type { IngestState, RawEvent } from '../../../src/extension-backend/domain/contracts';
import type { Logger } from '../../../src/extension-backend/util/logger';

/** The ingest keys and file lists use `/` on every platform (expandGlobs normalises Windows paths), so expectations built with path.join do too. */
const fwd = (p: string): string => (path.sep === '\\' ? p.replace(/\\/g, '/') : p);


// ── A concrete connector over a fake sink ──────────────────────────────────────

function ev(id: string, over: Partial<RawEvent> = {}): RawEvent {
  return {
    id, ts: 1_700_000_000_000, modelId: 'gpt-4o', surface: 'chat', source: 'local', repo: null, branch: null,
    attribution: null, language: null, requests: 1, promptTokens: 1, completionTokens: 1,
    cacheReadTokens: 0, cacheCreationTokens: 0, thinkingTokens: 0, ...over,
  };
}

class TestConnector extends BaseFileConnector {
  readonly id = 'test';
  readonly displayName = 'Test Connector';
  readonly capabilities = {
    tokenFields: [] as const,
    costCategories: [] as const,
    supportsRepoAttribution: false,
    sources: ['ndjson'] as const,
  };
  private target: DiscoverResult = { globs: [], allowedRoots: [], searchedDirs: [] };
  readonly contexts: ParseContext[] = [];
  readonly sources: Array<RowSource | undefined> = [];
  needle: string | undefined;
  merge = false;

  setTarget(t: DiscoverResult): void { this.target = t; }
  setRediscoverMs(ms: number): void { this.rediscoverMs = ms; }

  protected async discover(): Promise<DiscoverResult> {
    return this.target;
  }

  protected override linePrefilter(): ((line: Buffer) => boolean) | undefined {
    const needle = this.needle;
    return needle === undefined ? undefined : (line) => line.includes(needle);
  }

  protected override async buildContext(live: boolean): Promise<ParseContext> {
    const ctx = await super.buildContext(live);
    this.contexts.push(ctx);
    return ctx;
  }

  mapRow(row: Record<string, unknown>, _ctx: ParseContext, src?: RowSource): RawEvent | null {
    this.sources.push(src);
    if (typeof row['id'] !== 'string') return null;
    return ev(row['id'], { promptTokens: typeof row['tokens'] === 'number' ? row['tokens'] : 1 });
  }

  protected override mergeDuplicate(kept: RawEvent, incoming: RawEvent): RawEvent {
    return { ...kept, promptTokens: Math.max(kept.promptTokens ?? 0, incoming.promptTokens ?? 0) };
  }
}

/** A connector with no duplicate rule: every mapped row is handed to the store, which keeps the first. */
class NoMergeConnector extends BaseFileConnector {
  readonly id = 'no-merge';
  readonly displayName = 'No merge';
  readonly capabilities = { tokenFields: [] as const, costCategories: [] as const, supportsRepoAttribution: false, sources: ['ndjson'] as const };
  readonly handedOver: number[] = [];
  constructor(sink: IngestSink, private readonly target: DiscoverResult) {
    super(sink, new NoopFsWatcher(), recordingLogger().logger);
  }
  protected async discover(): Promise<DiscoverResult> { return this.target; }
  mapRow(row: Record<string, unknown>): RawEvent | null {
    return ev(String(row['id']), { promptTokens: Number(row['tokens']) });
  }
}

interface FakeSink extends IngestSink {
  rows: Map<string, RawEvent>;
  states: Map<string, IngestState>;
  log: string[];
  flushes: number;
  failInsert: boolean;
  insertDelayMs: number;
}

function fakeSink(): FakeSink {
  const sink: FakeSink = {
    rows: new Map(),
    states: new Map(),
    log: [],
    flushes: 0,
    failInsert: false,
    insertDelayMs: 0,
    insert: async (events) => {
      sink.log.push('insert');
      if (sink.insertDelayMs > 0) await new Promise((r) => setTimeout(r, sink.insertDelayMs));
      if (sink.failInsert) throw new Error('disk full');
      const fresh: RawEvent[] = [];
      for (const e of events) {
        if (sink.rows.has(e.id)) continue;
        sink.rows.set(e.id, e);
        fresh.push(e);
      }
      return { fresh };
    },
    flush: () => void sink.flushes++,
    listIngestState: async () => [...sink.states.values()],
    setIngestState: async (s) => {
      sink.log.push('state');
      sink.states.set(s.file, s);
    },
  };
  return sink;
}

function recordingLogger() {
  const warnings: string[] = [];
  const debugs: string[] = [];
  const logger: Logger = {
    debug: (_t, m) => void debugs.push(m),
    info() {},
    warn: (_t, m) => void warnings.push(m),
    error() {},
  };
  return { logger, warnings, debugs };
}

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-base-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const lines = (...objs: unknown[]): string => `${objs.map((o) => JSON.stringify(o)).join('\n')}\n`;
const globOf = (d: string): DiscoverResult => ({ globs: [`${d.replace(/\\/g, '/')}/**/*.jsonl`], allowedRoots: [d], searchedDirs: [d] });

function make(over: { sink?: FakeSink; watcher?: IFsWatcher; log?: ReturnType<typeof recordingLogger> } = {}) {
  const sink = over.sink ?? fakeSink();
  const log = over.log ?? recordingLogger();
  const c = new TestConnector(sink, over.watcher ?? new NoopFsWatcher(), log.logger);
  return { c, sink, log };
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('BaseFileConnector — lifecycle', () => {
  it('starts "idle", is "empty" with nothing discovered, and says what it searched', async () => {
    const { c } = make();
    assert.equal(c.getStatus(), 'idle');
    c.setTarget({ globs: [], allowedRoots: [], searchedDirs: ['/nowhere'] });
    await c.start();
    assert.equal(c.getStatus(), 'empty');
    assert.deepEqual(c.getLogPaths(), []);
    assert.deepEqual(c.getSearchedDirs(), ['/nowhere']);
    assert.deepEqual(c.getSetupRequirements(), []);
  });

  it('with nothing discovered it looks again on its own, so a log folder created later is picked up without a refresh', async () => {
    const { c, sink } = make();
    c.setRediscoverMs(25);
    c.setTarget({ globs: [], allowedRoots: [], searchedDirs: [dir] });
    await c.start();
    assert.equal(c.getStatus(), 'empty');
    await fs.writeFile(path.join(dir, 's.jsonl'), lines({ id: 'late-1' }));
    c.setTarget(globOf(dir)); // the tool ran for the first time and created its folder
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(c.getStatus(), 'ok');
    assert.ok(sink.rows.has('late-1'));
    c.dispose();
  });

  it('stops looking again once disposed', async () => {
    const { c, sink } = make();
    c.setRediscoverMs(25);
    c.setTarget({ globs: [], allowedRoots: [], searchedDirs: [dir] });
    await c.start();
    c.dispose();
    await fs.writeFile(path.join(dir, 's.jsonl'), lines({ id: 'never' }));
    c.setTarget(globOf(dir));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(c.getStatus(), 'empty');
    assert.equal(sink.rows.size, 0);
  });

  it('is "empty" for a sqlite target without a database path', async () => {
    const { c } = make();
    c.setTarget({ kind: 'sqlite', dbPath: '', query: 'SELECT 1', allowedRoots: [], searchedDirs: [] });
    await c.start();
    assert.equal(c.getStatus(), 'empty');
  });

  it('ingests every file the globs match, nested ones included, and goes "ok"', async () => {
    await fs.mkdir(path.join(dir, 'p', 'q'), { recursive: true });
    await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ id: 'a1' }, { id: 'a2' }));
    await fs.writeFile(path.join(dir, 'p', 'q', 'b.jsonl'), lines({ id: 'b1' }));
    await fs.writeFile(path.join(dir, 'p', 'ignored.txt'), lines({ id: 'x' }));
    const { c, sink } = make();
    c.setTarget(globOf(dir));
    await c.start();
    assert.deepEqual([...sink.rows.keys()].sort(), ['a1', 'a2', 'b1']);
    assert.equal(c.getStatus(), 'ok');
    assert.deepEqual([...sink.states.keys()].sort(), [fwd(path.join(dir, 'a.jsonl')), fwd(path.join(dir, 'p', 'q', 'b.jsonl'))].sort());
    assert.ok(sink.flushes >= 1, 'the sink is told the pass is over');
    // Each line is handed over with the file and the byte offset of its first byte.
    const a = c.sources.filter((s) => s?.file.endsWith('a.jsonl')).map((s) => s!.lineStartOffset);
    assert.deepEqual(a, [0, JSON.stringify({ id: 'a1' }).length + 1]);
  });

  it('persists a file\'s read state only AFTER its rows are inserted', async () => {
    await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ id: 'a1' }));
    const { c, sink } = make();
    c.setTarget(globOf(dir));
    await c.start();
    assert.deepEqual(sink.log, ['insert', 'state']);
    const state = sink.states.get(fwd(path.join(dir, 'a.jsonl')))!;
    assert.equal(state.byteOffset, (await fs.stat(path.join(dir, 'a.jsonl'))).size);
  });

  it('reads only what was appended since the last pass, and nothing for an unchanged file', async () => {
    const file = path.join(dir, 'a.jsonl');
    await fs.writeFile(file, lines({ id: 'a1' }));
    const { c, sink } = make();
    c.setTarget(globOf(dir));
    await c.start();
    sink.log.length = 0;
    await c.start();
    assert.deepEqual(sink.log, [], 'unchanged: no insert, no state write');

    await fs.appendFile(file, lines({ id: 'a2' }));
    await c.start();
    assert.deepEqual([...sink.rows.keys()], ['a1', 'a2']);
    assert.equal(c.sources.filter((s) => s?.file === fwd(file)).length, 2, 'a1 was parsed once, a2 once');
  });

  it('a line still being written is left for the next pass, whole', async () => {
    const file = path.join(dir, 'a.jsonl');
    await fs.writeFile(file, `${lines({ id: 'a1' })}{"id":"a2"`);
    const { c, sink } = make();
    c.setTarget(globOf(dir));
    await c.start();
    assert.deepEqual([...sink.rows.keys()], ['a1']);
    await fs.appendFile(file, '}\n');
    await c.start();
    assert.deepEqual([...sink.rows.keys()], ['a1', 'a2']);
  });

  it('re-reads a file that was rewritten, and says so', async () => {
    const file = path.join(dir, 'a.jsonl');
    await fs.writeFile(file, lines({ id: 'a1' }, { id: 'a2' }, { id: 'a3' }));
    const { c, sink, log } = make();
    c.setTarget(globOf(dir));
    await c.start();
    await fs.writeFile(file, lines({ id: 'b1' }));
    await c.start();
    assert.deepEqual([...sink.rows.keys()], ['a1', 'a2', 'a3', 'b1']);
    assert.ok(log.debugs.some((m) => /rewritten \(truncated\)/.test(m)), log.debugs.join('|'));
  });

  it('skips lines the prefilter rejects without parsing them, and lines that map to nothing', async () => {
    await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ id: 'a1', keep: true }, { id: 'a2' }, { noid: true, keep: true }));
    const { c, sink } = make();
    c.needle = '"keep"';
    c.setTarget(globOf(dir));
    await c.start();
    assert.deepEqual([...sink.rows.keys()], ['a1']);
    assert.equal(c.getStatus(), 'ok');
  });

  it('is "empty" when files exist but nothing maps, and "ok" stays "ok" on later quiet passes', async () => {
    await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ noid: 1 }));
    const { c } = make();
    c.setTarget(globOf(dir));
    await c.start();
    assert.equal(c.getStatus(), 'empty');
    await fs.appendFile(path.join(dir, 'a.jsonl'), lines({ id: 'a1' }));
    await c.start();
    assert.equal(c.getStatus(), 'ok');
    await c.start();
    assert.equal(c.getStatus(), 'ok', 'eventsSeenEver keeps it ok when a pass finds nothing new');
  });

  it('merges same-id lines of one batch with the connector\'s rule, and keeps the first otherwise', async () => {
    await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ id: 'm', tokens: 5 }, { id: 'm', tokens: 40 }, { id: 'm', tokens: 7 }));
    const { c, sink } = make();
    c.setTarget(globOf(dir));
    await c.start();
    assert.equal(sink.rows.get('m')!.promptTokens, 40);

    const plainSink = fakeSink();
    const batches: number[] = [];
    const realInsert = plainSink.insert;
    plainSink.insert = async (events) => { batches.push(events.length); return realInsert(events); };
    const plain = new NoMergeConnector(plainSink, globOf(dir));
    await plain.start();
    assert.deepEqual(batches, [3], 'all three lines are handed over');
    assert.equal(plainSink.rows.get('m')!.promptTokens, 5, 'the store keeps the first');
  });

  it('a failing insert is an "error", persists nothing for that file, and does not stop the other files', async () => {
    await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ id: 'a1' }));
    await fs.writeFile(path.join(dir, 'b.jsonl'), lines({ id: 'b1' }));
    const { c, sink, log } = make();
    c.setTarget(globOf(dir));
    sink.failInsert = true;
    await c.start();
    assert.equal(c.getStatus(), 'error');
    assert.equal(sink.states.size, 0, 'no state: the rows were not stored');
    assert.equal(log.warnings.filter((m) => /ingest error in/.test(m)).length, 2, 'both files were tried');

    sink.failInsert = false;
    await c.start();
    assert.equal(c.getStatus(), 'ok');
    assert.deepEqual([...sink.rows.keys()].sort(), ['a1', 'b1']);
    assert.equal(sink.states.size, 2);
  });

  it('a failure before any file is read (the state list) is an "error" too', async () => {
    const { c, sink } = make();
    sink.listIngestState = async () => { throw new Error('db gone'); };
    c.setTarget(globOf(dir));
    await c.start();
    assert.equal(c.getStatus(), 'error');
  });

  it('a file that vanished is not an error, and one that cannot be read is reported once', async () => {
    const gone = path.join(dir, 'gone.jsonl');
    const { c, log } = make();
    c.setTarget({ globs: [gone], allowedRoots: [dir], searchedDirs: [dir] });
    await c.start();
    assert.equal(c.getStatus(), 'empty');
    assert.equal(log.warnings.length, 0);

    // A directory where a file is expected.
    const notAFile = path.join(dir, 'dir.jsonl');
    await fs.mkdir(notAFile);
    c.setTarget({ globs: [notAFile], allowedRoots: [dir], searchedDirs: [dir] });
    await c.start();
    await c.start();
    assert.equal(log.warnings.filter((m) => m.includes('cannot read')).length, 1, 'logged once, quiet afterwards');
    assert.equal(c.getStatus(), 'empty');
  });
});

describe('BaseFileConnector — the live attribution window', () => {
  it('a file is "live" once it has an ingest_state row, never on its first read', async () => {
    const file = path.join(dir, 'a.jsonl');
    await fs.writeFile(file, lines({ id: 'a1' }));
    const { c, sink } = make();
    c.setTarget(globOf(dir));
    await c.start();
    assert.equal(c.contexts[0]!.liveThresholdMs, undefined, 'the backfill is not live, however recent its rows');

    await fs.appendFile(file, lines({ id: 'a2' }));
    await c.start();
    const live = c.contexts[1]!;
    assert.ok(live.liveThresholdMs !== undefined && Math.abs(live.liveThresholdMs - (live.now - LIVE_WINDOW_MS)) < 5);

    // clear() wipes the state: the next read is a backfill again.
    sink.states.clear();
    await c.start();
    assert.equal(c.contexts[2]!.liveThresholdMs, undefined);
  });

  it('buildContext carries the clock and the editor state only when there is some', async () => {
    const { c } = make();
    const ctx = await (c as unknown as { buildContext(live: boolean): Promise<ParseContext> }).buildContext(false);
    assert.ok(typeof ctx.now === 'number');
    assert.ok(!('pricePerCredit' in ctx), 'no prices in the parse context');
  });
});

describe('BaseFileConnector — a SQLite span database', () => {
  function makeDb(file: string, rows: Array<[string, bigint | number]>): void {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE spans (id TEXT, big INTEGER)');
    const ins = db.prepare('INSERT INTO spans (id, big) VALUES (?, ?)');
    db.exec('BEGIN');
    for (const [id, big] of rows) ins.run(id, big);
    db.exec('COMMIT');
    db.close();
  }

  class SqliteConnector extends TestConnector {
    override mapRow(row: Record<string, unknown>, ctx: ParseContext, src?: RowSource): RawEvent | null {
      this.sources.push(src);
      void ctx;
      // INTEGER columns arrive as bigints (a nanosecond epoch is above 2^53).
      return ev(String(row['id']), { ts: Number(row['big'] as bigint / 1_000_000n) });
    }
  }

  it('reads the rows, with INTEGERs above 2^53 intact, and remembers the database was read', async () => {
    const db = path.join(dir, 'spans.db');
    makeDb(db, [['s1', 1_769_932_799_999_000_000n], ['s2', 1_769_932_800_000_000_000n]]);
    const sink = fakeSink();
    const c = new SqliteConnector(sink, new NoopFsWatcher(), recordingLogger().logger);
    c.setTarget({ kind: 'sqlite', dbPath: db, query: 'SELECT * FROM spans', allowedRoots: [dir], searchedDirs: [dir] });
    await c.start();
    assert.deepEqual([...sink.rows.values()].map((e) => [e.id, e.ts]), [['s1', 1_769_932_799_999], ['s2', 1_769_932_800_000]]);
    assert.equal(c.getStatus(), 'ok');
    assert.equal(sink.states.get(db)!.headHash, 'sqlite');
    assert.ok(c.sources.every((s) => s === undefined), 'no file or offset for a database row');
    assert.equal(c.contexts[0]!.liveThresholdMs, undefined);

    // Unchanged (size and mtime): skipped, not read again.
    sink.log.length = 0;
    await c.start();
    assert.deepEqual(sink.log, []);

    // Changed: read again, now "live".
    const handle = new DatabaseSync(db);
    handle.exec("INSERT INTO spans (id, big) VALUES ('s3', 1769932801000000000)");
    handle.close();
    await c.start();
    assert.ok(sink.rows.has('s3'));
    assert.ok(c.contexts[1]!.liveThresholdMs !== undefined);
  });

  it('flushes big databases in batches', async () => {
    const db = path.join(dir, 'spans.db');
    makeDb(db, Array.from({ length: 1_200 }, (_, i): [string, number] => [`s${i}`, 1_700_000_000_000_000 + i]));
    const sink = fakeSink();
    const c = new SqliteConnector(sink, new NoopFsWatcher(), recordingLogger().logger);
    c.setTarget({ kind: 'sqlite', dbPath: db, query: 'SELECT * FROM spans', allowedRoots: [dir], searchedDirs: [dir] });
    await c.start();
    assert.equal(sink.rows.size, 1_200);
    assert.equal(sink.log.filter((l) => l === 'insert').length, 3, '500 + 500 + 200');
  });

  it('a missing database is quiet; one that cannot be opened is logged once and never throws', async () => {
    const sink = fakeSink();
    const log = recordingLogger();
    const c = new SqliteConnector(sink, new NoopFsWatcher(), log.logger);
    const db = path.join(dir, 'spans.db');
    c.setTarget({ kind: 'sqlite', dbPath: db, query: 'SELECT * FROM spans', allowedRoots: [dir], searchedDirs: [dir] });
    await c.start();
    assert.equal(log.warnings.length, 0);
    assert.equal(c.getStatus(), 'empty');

    await fs.writeFile(db, 'this is not a database, just text that is long enough to be read as a header'.repeat(10));
    await c.start();
    await c.start();
    assert.equal(log.warnings.filter((m) => m.includes('cannot read')).length, 1);
    assert.equal(sink.states.size, 0);
    assert.equal(c.getStatus(), 'empty');

    // The query fails (no such table): the same quiet failure, and recovery once it works.
    await fs.rm(db);
    makeDb(db, [['s1', 1_769_932_799_999_000_000n]]);
    c.setTarget({ kind: 'sqlite', dbPath: db, query: 'SELECT * FROM nothing', allowedRoots: [dir], searchedDirs: [dir] });
    await c.start();
    assert.equal(log.warnings.filter((m) => m.includes('cannot read')).length, 1, 'still the one report: the failure is remembered');
    c.setTarget({ kind: 'sqlite', dbPath: db, query: 'SELECT * FROM spans', allowedRoots: [dir], searchedDirs: [dir] });
    await c.start();
    assert.equal(sink.rows.size, 1);
    assert.equal(c.getStatus(), 'ok');
  });

  it('notices the write-ahead log when sizing the database', async () => {
    const db = path.join(dir, 'spans.db');
    makeDb(db, [['s1', 1_769_932_799_999_000_000n]]);
    await fs.writeFile(`${db}-wal`, '');
    const sink = fakeSink();
    const c = new SqliteConnector(sink, new NoopFsWatcher(), recordingLogger().logger);
    c.setTarget({ kind: 'sqlite', dbPath: db, query: 'SELECT * FROM spans', allowedRoots: [dir], searchedDirs: [dir] });
    await c.start();
    const { size } = sink.states.get(db)!;
    assert.equal(size, (await fs.stat(db)).size, 'an empty -wal adds nothing');
  });
});

describe('BaseFileConnector — watching and coalescing', () => {
  it('dispose() does not throw without watchers, and closes the ones start() created', async () => {
    const { c } = make();
    assert.doesNotThrow(() => c.dispose());
    const real = new TestConnector(fakeSink()); // the real fs.watch, on a real directory
    real.setTarget(globOf(dir));
    await real.start();
    assert.doesNotThrow(() => real.dispose());
  });

  it('dispose() clears a pending debounce timer, and swallows errors from watcher.close()', async () => {
    let capturedCb: (() => void) | undefined;
    const watcher: IFsWatcher = {
      watch: (_dir, cb) => { capturedCb = cb; return { close() { throw new Error('fs error'); } }; },
    };
    const { c } = make({ watcher });
    c.setTarget(globOf(dir));
    await c.start();
    capturedCb!();
    assert.doesNotThrow(() => c.dispose());
  });

  it('overlapping runIngest calls coalesce into one queued re-run', async () => {
    await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ id: 'a1' }));
    const { c, sink } = make();
    sink.insertDelayMs = 20;
    const target = globOf(dir);
    c.setTarget(target);
    let inFlight = 0;
    let maxInFlight = 0;
    let passes = 0;
    const realList = sink.listIngestState;
    sink.listIngestState = async () => {
      passes++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await realList();
      } finally {
        await new Promise((r) => setTimeout(r, 30));
        inFlight--;
      }
    };
    const run = (c as unknown as { runIngest(t: DiscoverResult): Promise<void> }).runIngest.bind(c);
    await Promise.all([run(target), run(target), run(target), run(target)]);
    assert.equal(maxInFlight, 1, 'ingest passes must never overlap');
    assert.equal(passes, 2, 'concurrent triggers coalesce into exactly one re-run');
  });

  function countingWatcher() {
    const stats = { watches: 0, closes: 0, dirs: [] as string[] };
    const watcher: IFsWatcher = {
      watch: (d) => {
        stats.watches++;
        stats.dirs.push(d);
        return { close: () => { stats.closes++; } };
      },
    };
    return { stats, watcher };
  }

  it('does not add a watcher per refresh', async () => {
    const { stats, watcher } = countingWatcher();
    const { c } = make({ watcher });
    c.setTarget(globOf(dir));
    await c.start();
    await c.start();
    await c.start();
    assert.equal(stats.watches, 1, 'one recursive watcher for the root, however many refreshes');
    assert.equal(stats.closes, 0, 'the live watcher is kept, not churned');
    c.dispose();
    assert.equal(stats.closes, 1, 'dispose closes exactly the one watcher');
  });

  it('closes watchers for roots that disappear and watches new ones', async () => {
    const { stats, watcher } = countingWatcher();
    const { c } = make({ watcher });
    c.setTarget({ globs: [`${dir}/a/*.jsonl`], allowedRoots: ['/tmp/a'], searchedDirs: ['/tmp/a'] });
    await c.start();
    c.setTarget({ globs: [`${dir}/b/*.jsonl`], allowedRoots: ['/tmp/b'], searchedDirs: ['/tmp/b'] });
    await c.start();
    assert.deepEqual(stats.dirs, ['/tmp/a', '/tmp/b']);
    assert.equal(stats.closes, 1, 'the stale root watcher is closed');
    c.setTarget({ globs: [], allowedRoots: [], searchedDirs: [] });
    await c.start();
    assert.equal(stats.closes, 2);
    assert.equal(c.getStatus(), 'empty');
  });

  it('retries a root whose watch failed instead of remembering the failure', async () => {
    let attempts = 0;
    const flaky: IFsWatcher = {
      watch: () => {
        attempts++;
        if (attempts <= 2) throw new Error('EMFILE'); // recursive + flat fallback of the first start()
        return { close() {} };
      },
    };
    const { c } = make({ watcher: flaky });
    c.setTarget(globOf(dir));
    await c.start();
    await c.start();
    assert.equal(attempts, 3, 'the second refresh tries the root again');
    await c.start();
    assert.equal(attempts, 3, 'and stops once a watcher is held');
  });

  const codeError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated`), { code });

  it('hitting the inotify watch limit (ENOSPC) is warned about once, not on every refresh', async () => {
    let attempts = 0;
    const exhausted: IFsWatcher = { watch: () => { attempts++; throw codeError('ENOSPC'); } };
    const log = recordingLogger();
    const { c } = make({ watcher: exhausted, log });
    c.setTarget(globOf(dir));
    await c.start();
    await c.start();
    await c.start();
    assert.equal(attempts, 6, 'each refresh retries (recursive, then flat)');
    assert.equal(log.warnings.length, 1);
    assert.match(log.warnings[0]!, /ENOSPC.*refresh interval.*max_user_watches/s);
  });

  it('other watch failures stay at debug level', async () => {
    const broken: IFsWatcher = { watch: () => { throw codeError('EPERM'); } };
    const log = recordingLogger();
    const { c } = make({ watcher: broken, log });
    c.setTarget(globOf(dir));
    await c.start();
    assert.deepEqual(log.warnings, []);
    assert.ok(log.debugs.some((m) => /relying on interval polling/.test(m)));
  });

  it('a watcher that dies later (directory deleted on Windows: EPERM) is dropped so the next refresh re-creates it', async () => {
    const created: Array<{ closed: boolean; fail: (err: unknown) => void }> = [];
    const watcher: IFsWatcher = {
      watch: (_d, _cb, _recursive, onError) => {
        const w = { closed: false, fail: (err: unknown) => onError?.(err) };
        created.push(w);
        return { close: () => { w.closed = true; } };
      },
    };
    const log = recordingLogger();
    const { c } = make({ watcher, log });
    c.setTarget(globOf(dir));
    await c.start();
    created[0]!.fail(codeError('EPERM'));
    assert.ok(created[0]!.closed);
    assert.deepEqual(log.warnings, [], 'a vanished directory is not worth a warning');
    await c.start();
    assert.equal(created.length, 2, 'a fresh watcher replaces the dead one');
    created[1]!.fail(codeError('ENOSPC'));
    assert.equal(log.warnings.length, 1, 'a resource limit is reported');
    c.dispose();
  });

  it('an unreadable subdirectory (EACCES) does not kill the watcher', async () => {
    let fail: (err: unknown) => void = () => undefined;
    let closes = 0;
    const watcher: IFsWatcher = { watch: (_d, _cb, _r, onError) => { fail = onError!; return { close: () => { closes++; } }; } };
    const log = recordingLogger();
    const { c } = make({ watcher, log });
    c.setTarget(globOf(dir));
    await c.start();
    fail(codeError('EACCES'));
    assert.equal(closes, 0);
    await c.start();
    assert.equal(closes, 0, 'still the same watcher');
    assert.ok(log.debugs.some((m) => /cannot read part of/.test(m)));
    c.dispose();
  });

  it('reports "loading" only for the first pass, not for later refreshes', async () => {
    await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ id: 'a1' }));
    const seen: string[] = [];
    const { c, sink } = make();
    const realInsert = sink.insert;
    sink.insert = async (events) => { seen.push(c.getStatus()); return realInsert(events); };
    c.setTarget(globOf(dir));
    await c.start();
    await fs.appendFile(path.join(dir, 'a.jsonl'), lines({ id: 'a2' }));
    await c.start();
    await fs.appendFile(path.join(dir, 'a.jsonl'), lines({ id: 'a3' }));
    await c.start();
    assert.deepEqual(seen, ['loading', 'ok', 'ok']);
  });

  it('a debounced reparse reads what was appended, using the re-discovered target', async () => {
    let cb: (() => void) | undefined;
    const watcher: IFsWatcher = { watch: (_d, fn) => { cb = fn; return { close() {} }; } };
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-base-b-'));
    try {
      await fs.writeFile(path.join(dir, 'a.jsonl'), lines({ id: 'a1' }));
      const { c, sink } = make({ watcher });
      c.setTarget(globOf(dir));
      await c.start();
      cb!(); // schedules the debounce against the first target
      await fs.writeFile(path.join(other, 'b.jsonl'), lines({ id: 'b1' }));
      c.setTarget({ ...globOf(other), allowedRoots: [dir] });
      await c.start();
      assert.ok(sink.rows.has('b1'));
      await fs.appendFile(path.join(other, 'b.jsonl'), lines({ id: 'b2' }));
      await new Promise((r) => setTimeout(r, 1800));
      assert.ok(sink.rows.has('b2'), 'the timer fired against the target of the refresh');
      c.dispose();
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  it('ignores a watcher callback when nothing is being tracked', async () => {
    let cb: (() => void) | undefined;
    const watcher: IFsWatcher = { watch: (_d, fn) => { cb = fn; return { close() {} }; } };
    const { c, sink } = make({ watcher });
    c.setTarget(globOf(dir));
    await c.start();
    c.setTarget({ globs: [], allowedRoots: [], searchedDirs: [] });
    await c.start();
    cb!();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sink.log, []);
  });
});
