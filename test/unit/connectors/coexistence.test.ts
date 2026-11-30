/**
 * Both Copilot and Claude Code connectors can be registered and run at once
 * (the extension does this by default via ConnectorRegistry in container.ts).
 * These tests confirm the two don't collide on identity — each file's read
 * state, event ids, or `source` tagging — and that the store aggregates the
 * events of both correctly rather than one clobbering the other.
 */
import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CopilotConnector } from '../../../src/extension-backend/ingest/CopilotConnector';
import { ClaudeCodeConnector } from '../../../src/extension-backend/ingest/ClaudeCodeConnector';
import { ConnectorRegistry } from '../../../src/extension-backend/ingest/ConnectorRegistry';
import { NoopFsWatcher } from '../../../src/extension-backend/ingest/IFsWatcher';
import type { IWorkspaceFolderMatcher } from '../../../src/extension-backend/ingest/WorkspaceFolderMatcher';
import type { ParseContext } from '../../../src/extension-backend/ingest/otelParse';
import { SnapshotReader } from '../../../src/extension-backend/app/SnapshotReader';
import { priceUsage } from '../../../src/extension-backend/domain/pricing';
import { SqliteEventStore } from '../../../src/extension-backend/store/sqlite/SqliteEventStore';
import { createIngestSink } from '../../../src/extension-backend/wiring/ingestSink';
import { FROZEN } from '../../golden/frozen';

/** The ingest keys and file lists use `/` on every platform (expandGlobs normalises Windows paths), so expectations built with path.join do too. */
const fwd = (p: string): string => (path.sep === '\\' ? p.replace(/\\/g, '/') : p);


const now = new Date('2026-01-15T10:00:00.000Z').getTime();
const noopMatcher: IWorkspaceFolderMatcher = { resolve: () => undefined };
const silent = { debug() {}, info() {}, warn() {}, error() {} };

const sink = { insert: async () => ({ fresh: [] }), listIngestState: async () => [], setIngestState: async () => {} };
const ctx: ParseContext = { now };

const copilotLine = {
  spanId: 'sp-1',
  timestamp: '2026-01-15T10:00:00.000Z',
  attributes: { 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 50 },
};
const claudeLine = {
  type: 'assistant',
  message: { id: 'msg_1', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 200, output_tokens: 80 } },
  requestId: 'req_1',
  timestamp: '2026-01-15T10:01:00.000Z',
};

class DirClaude extends ClaudeCodeConnector {
  constructor(private readonly dir: string, s: ConstructorParameters<typeof ClaudeCodeConnector>[0]) {
    super(s, noopMatcher, new NoopFsWatcher(), silent);
  }
  protected override async discover() {
    return { globs: [`${this.dir.replace(/\\/g, '/')}/**/*.jsonl`], allowedRoots: [this.dir], searchedDirs: [this.dir] };
  }
}

describe('Copilot + Claude Code connector coexistence', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-coexist-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('use distinct connector ids', () => {
    const copilot = new CopilotConnector(sink, () => ({ kind: 'none', path: '' }));
    const claudeCode = new ClaudeCodeConnector(sink, noopMatcher);
    assert.notEqual(copilot.id, claudeCode.id);
  });

  it('ConnectorRegistry holds both without one replacing the other', () => {
    const copilot = new CopilotConnector(sink, () => ({ kind: 'none', path: '' }));
    const claudeCode = new ClaudeCodeConnector(sink, noopMatcher);
    const registry = new ConnectorRegistry().register(copilot).register(claudeCode).build();
    assert.equal(registry.length, 2);
    assert.deepEqual(registry.map((c) => c.id).sort(), ['claude-code', 'copilot']);
  });

  it('events mapped by each connector carry distinct source values and ids', () => {
    const copilot = new CopilotConnector(sink, () => ({ kind: 'none', path: '' }));
    const claudeCode = new ClaudeCodeConnector(sink, noopMatcher);
    const copilotEvent = copilot.mapRow(copilotLine, ctx);
    const claudeEvent = claudeCode.mapRow(claudeLine, ctx);
    assert.ok(copilotEvent && claudeEvent);
    assert.equal(copilotEvent.source, 'local');
    assert.equal(claudeEvent.source, 'claude-code');
    assert.notEqual(copilotEvent.id, claudeEvent.id);
  });

  it('two connectors on one store keep their own files\' read state, and the store aggregates both sources', async () => {
    const claudeDir = path.join(dir, 'claude');
    await fs.mkdir(claudeDir);
    await fs.writeFile(path.join(claudeDir, 's.jsonl'), `${JSON.stringify(claudeLine)}\n`);
    const otel = path.join(dir, 'otel.jsonl');
    await fs.writeFile(otel, `${JSON.stringify(copilotLine)}\n`);

    const store = await SqliteEventStore.open(':memory:');
    try {
      const shared = createIngestSink(store, {}, silent);
      const copilot = new CopilotConnector(shared, () => ({ kind: 'ndjson', path: otel }), [], new NoopFsWatcher(), silent);
      const claudeCode = new DirClaude(claudeDir, shared);
      await Promise.all([copilot.start(), claudeCode.start()]);
      assert.equal(copilot.getStatus(), 'ok');
      assert.equal(claudeCode.getStatus(), 'ok');

      // Each file has its own row: reading one never marks the other as read.
      assert.deepEqual((await store.listIngestState()).map((s) => s.file).sort(), [otel, path.join(claudeDir, 's.jsonl')].map(fwd).sort());
      const before = store.dataVersion();
      await Promise.all([copilot.start(), claudeCode.start()]);
      assert.equal(store.dataVersion(), before, 'a second pass finds nothing new');

      const pricing = { snapshot: () => FROZEN };
      const data = await new SnapshotReader(store, pricing).read({}, now);
      assert.deepEqual(data.dims.sources, ['claude-code', 'local']);
      assert.deepEqual(data.dims.models, ['claude-sonnet-4-5-20250929', 'gpt-4o']);
      // Total credits are the sum of both connectors' events, not just one.
      const rows: Array<Parameters<typeof priceUsage>[0]> = [];
      for await (const chunk of store.exportRows()) rows.push(...chunk);
      assert.equal(rows.length, 2);
      const expected = rows.reduce((a, r) => a + priceUsage(r, FROZEN).credits, 0);
      assert.ok(expected > 0);
      assert.ok(Math.abs(data.totals.all.credits - expected) < 1e-9);
      assert.equal(data.totals.all.eventCount, 2);
      copilot.dispose();
      claudeCode.dispose();
    } finally {
      await store.close();
    }
  });
});
