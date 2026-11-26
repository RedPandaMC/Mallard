import { strict as assert } from 'assert';
import * as path from 'path';
import { CopilotConnector } from '../../../src/extension-backend/ingest/CopilotConnector';
import type { CopilotOtelSource } from '../../../src/extension-backend/config';
import type { SetupRequirement } from '../../../src/extension-backend/ingest/SetupRequirement';
import type { ParseContext } from '../../../src/extension-backend/ingest/otelParse';
import type { IngestSink } from '../../../src/extension-backend/ingest/BaseFileConnector';
import { fileKeyOf } from '../../../src/extension-backend/ingest/connectorUtils';

const now = new Date('2026-01-15T10:00:00.000Z').getTime();
const NONE: CopilotOtelSource = { kind: 'none', path: '' };

const sink: IngestSink = {
  insert: async () => ({ fresh: [] }),
  listIngestState: async () => [],
  setIngestState: async () => {},
};

function makeConnector(
  resolveOtel: () => CopilotOtelSource = () => NONE,
  requirements: SetupRequirement[] = [],
): CopilotConnector {
  return new CopilotConnector(sink, resolveOtel, requirements);
}

function makeCtx(overrides?: Partial<ParseContext>): ParseContext {
  return { now, ...overrides };
}

const baseAttrs = {
  'gen_ai.request.model': 'gpt-4o',
  'gen_ai.usage.input_tokens': 100,
  'gen_ai.usage.output_tokens': 50,
};

type DiscoverShape = {
  globs?: string[];
  kind?: string;
  dbPath?: string;
  query?: string;
  allowedRoots: string[];
  searchedDirs: string[];
};
const discoverOf = (c: CopilotConnector): Promise<DiscoverShape> =>
  (c as unknown as { discover(): Promise<DiscoverShape> }).discover();

describe('CopilotConnector — lifecycle', () => {
  it('discover() returns an empty ndjson target when no OTel source is configured', async () => {
    const result = await discoverOf(makeConnector(() => NONE));
    assert.deepEqual(result.globs, []);
    assert.deepEqual(result.allowedRoots, []);
    assert.deepEqual(result.searchedDirs, []);
  });

  it('discover() returns an ndjson glob at the configured OTel outfile', async () => {
    const file = path.join('/tmp', 'otel', 'copilot.jsonl');
    const result = await discoverOf(makeConnector(() => ({ kind: 'ndjson', path: file })));
    assert.equal(result.globs?.length, 1);
    assert.ok(result.globs?.[0]?.endsWith('copilot.jsonl'));
    assert.ok(!result.globs?.[0]?.includes('\\'), 'globs use forward slashes');
    assert.ok(result.allowedRoots.includes(path.dirname(file)));
  });

  it('discover() returns a sqlite target when the OTel source is a DB', async () => {
    const db = path.join('/tmp', 'otel', 'copilot.sqlite');
    const result = await discoverOf(makeConnector(() => ({ kind: 'sqlite', path: db })));
    assert.equal(result.kind, 'sqlite');
    assert.equal(result.dbPath, db);
    assert.equal(result.query, 'SELECT * FROM spans', 'plain SQLite, no attached alias');
  });

  it('getSetupRequirements() returns the injected requirements', () => {
    const req = { id: 'copilot-otel' } as unknown as SetupRequirement;
    assert.deepEqual(makeConnector(() => NONE, [req]).getSetupRequirements(), [req]);
  });
});

describe('CopilotConnector.mapRow()', () => {
  it('returns null when no model field is present', () => {
    const connector = makeConnector();
    const result = connector.mapRow({ attributes: {} }, makeCtx());
    assert.equal(result, null);
  });

  it('extracts model, tokens, and sets source to "local"', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: baseAttrs },
      makeCtx(),
    );
    assert.ok(result);
    assert.equal(result.modelId, 'gpt-4o');
    assert.equal(result.source, 'local');
    assert.equal(result.promptTokens, 100);
    assert.equal(result.completionTokens, 50);
  });

  it('gives two same-model/timestamp spans distinct ids via span id', () => {
    const connector = makeConnector();
    const ts = '2026-01-15T10:00:00.000Z';
    const a = connector.mapRow({ timestamp: ts, span_id: 'span-a', attributes: baseAttrs }, makeCtx());
    const b = connector.mapRow({ timestamp: ts, span_id: 'span-b', attributes: baseAttrs }, makeCtx());
    assert.ok(a && b);
    assert.notEqual(a.id, b.id, 'distinct span ids must yield distinct ids');
  });

  it('reuses the same id for the same span id (re-ingest dedups)', () => {
    const connector = makeConnector();
    const row = { timestamp: '2026-01-15T10:00:00.000Z', span_id: 'span-x', attributes: baseAttrs };
    const first = connector.mapRow(row, makeCtx());
    const second = connector.mapRow(row, makeCtx());
    assert.ok(first && second);
    assert.equal(first.id, second.id);
  });

  it('uses row.time as fallback when timestamp is absent', () => {
    const connector = makeConnector();
    const time = '2026-01-15T10:00:00.000Z';
    const result = connector.mapRow(
      { time, attributes: baseAttrs },
      makeCtx(),
    );
    assert.ok(result);
    assert.equal(result.ts, new Date(time).getTime());
  });

  it('falls through to attrs.timestamp when both row.timestamp and row.time are absent', () => {
    const connector = makeConnector();
    const ts = '2026-01-15T10:00:00.000Z';
    const result = connector.mapRow(
      { attributes: { ...baseAttrs, timestamp: ts } },
      makeCtx(),
    );
    assert.ok(result);
    assert.equal(result.ts, new Date(ts).getTime());
  });

  it('skips rows with an unparseable timestamp (would mis-bucket into "now")', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: 'not-a-date', attributes: baseAttrs },
      makeCtx(),
    );
    assert.equal(result, null);
  });

  it('skips rows whose timestamp is an object', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: { value: 1 }, attributes: baseAttrs },
      makeCtx(),
    );
    assert.equal(result, null);
  });

  it('uses numeric timestamp directly', () => {
    const connector = makeConnector();
    const ts = 1700000000000;
    const result = connector.mapRow(
      { timestamp: ts, attributes: baseAttrs },
      makeCtx(),
    );
    assert.ok(result);
    assert.equal(result.ts, ts);
  });

  it('uses rec-level attributes when rec.attributes is absent', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', 'gen_ai.request.model': 'gpt-4o' },
      makeCtx(),
    );
    assert.ok(result);
    assert.equal(result.modelId, 'gpt-4o');
  });

  it('sets surface via toSurface — inline/completion', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: { ...baseAttrs, 'gen_ai.operation.surface': 'completion' } },
      makeCtx(),
    );
    assert.equal(result?.surface, 'inline');
  });

  it('sets surface via toSurface — agent', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: { ...baseAttrs, 'gen_ai.operation.surface': 'agent' } },
      makeCtx(),
    );
    assert.equal(result?.surface, 'agent');
  });

  it('sets surface via toSurface — edit', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: { ...baseAttrs, 'gen_ai.operation.surface': 'edit' } },
      makeCtx(),
    );
    assert.equal(result?.surface, 'edit');
  });

  it('sets surface via toSurface — chat', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: { ...baseAttrs, 'gen_ai.operation.surface': 'chat' } },
      makeCtx(),
    );
    assert.equal(result?.surface, 'chat');
  });

  it('sets surface to "unknown" for unrecognised value', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: { ...baseAttrs, 'gen_ai.operation.surface': 'something_new' } },
      makeCtx(),
    );
    assert.equal(result?.surface, 'unknown');
  });

  it('includes repo from ctx', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: baseAttrs },
      makeCtx({ repo: 'org/repo', liveThresholdMs: 0 }),
    );
    assert.equal(result?.repo, 'org/repo');
  });

  it('includes branch from ctx', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: baseAttrs },
      makeCtx({ branch: 'main', liveThresholdMs: 0 }),
    );
    assert.equal(result?.branch, 'main');
  });

  describe('attribution liveness', () => {
    const rowAt = (iso: string) => ({ timestamp: iso, attributes: baseAttrs });
    const tsOf = (iso: string) => Date.parse(iso);

    it('marks live heuristic attribution', () => {
      const connector = makeConnector();
      const iso = '2026-01-15T10:00:00.000Z';
      const result = connector.mapRow(
        rowAt(iso),
        makeCtx({ repo: 'org/repo', branch: 'main', liveThresholdMs: tsOf(iso) - 1000 }),
      );
      assert.equal(result?.repo, 'org/repo');
      assert.equal(result?.branch, 'main');
      assert.equal(result?.attribution, 'heuristic');
    });

    it('leaves backfilled rows unattributed when no watermark exists (no liveThresholdMs)', () => {
      const connector = makeConnector();
      const result = connector.mapRow(
        rowAt('2026-01-15T10:00:00.000Z'),
        makeCtx({ repo: 'org/repo', branch: 'main' }),
      );
      assert.equal(result?.repo, null);
      assert.equal(result?.branch, null);
      assert.equal(result?.attribution, null);
    });

    it('leaves rows older than the live window unattributed', () => {
      const connector = makeConnector();
      const iso = '2026-01-15T10:00:00.000Z';
      const result = connector.mapRow(
        rowAt(iso),
        makeCtx({ repo: 'org/repo', liveThresholdMs: tsOf(iso) + 1 }),
      );
      assert.equal(result?.repo, null);
      assert.equal(result?.attribution, null);
    });

    it('sets no attribution when live but no repo resolves', () => {
      const connector = makeConnector();
      const result = connector.mapRow(
        rowAt('2026-01-15T10:00:00.000Z'),
        makeCtx({ liveThresholdMs: 0 }),
      );
      assert.equal(result?.repo, null);
      assert.equal(result?.attribution, null);
    });
  });

  describe('language detection', () => {
    const iso = '2026-01-15T10:00:00.000Z';
    const ts = Date.parse(iso);

    it('applies the active-editor language to live rows only', () => {
      const connector = makeConnector();
      const live = connector.mapRow(
        { timestamp: iso, attributes: baseAttrs },
        makeCtx({ language: 'typescript', liveThresholdMs: ts - 1000 }),
      );
      assert.equal(live?.language, 'typescript');

      const backfill = connector.mapRow(
        { timestamp: iso, attributes: baseAttrs },
        makeCtx({ language: 'typescript' }),
      );
      assert.equal(backfill?.language, null);
    });

    it('prefers a language named in the span itself, even on backfill', () => {
      const connector = makeConnector();
      const result = connector.mapRow(
        { timestamp: iso, attributes: { ...baseAttrs, languageId: 'python' } },
        makeCtx({ language: 'typescript' }),
      );
      assert.equal(result?.language, 'python');
    });
  });

  it('stores a span that reports no tokens with NULL token columns (it prices through credits) and no price at all', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: { 'gen_ai.request.model': 'gpt-4o' } },
      makeCtx(),
    );
    assert.ok(result);
    assert.deepEqual(
      [result.promptTokens, result.completionTokens, result.requests, result.cacheReadTokens, result.cacheCreationTokens, result.thinkingTokens],
      [null, null, 1, 0, 0, 0],
    );
    assert.ok(!('credits' in result) && !('cost' in result) && !('costByCategory' in result));
  });

  it('rejects negative token counts — stored as undefined', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      {
        timestamp: '2026-01-15T10:00:00.000Z',
        attributes: { 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': -100, 'gen_ai.usage.output_tokens': 50 },
      },
      makeCtx(),
    );
    assert.ok(result);
    assert.equal(result.promptTokens, null);
    assert.equal(result.completionTokens, 50);
  });

  it('parses string token values via num()', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      {
        timestamp: '2026-01-15T10:00:00.000Z',
        attributes: { 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': '100', 'gen_ai.usage.output_tokens': '50' },
      },
      makeCtx(),
    );
    assert.ok(result);
    assert.equal(result.promptTokens, 100);
    assert.equal(result.completionTokens, 50);
  });

  it('keeps the logged model spelling (the stored id is what the log says)', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: { ...baseAttrs, 'gen_ai.request.model': 'GPT-4o' } },
      makeCtx(),
    );
    assert.equal(result?.modelId, 'GPT-4o');
  });

  it('keys the id on the file as DuckDB used to report it (forward slashes), so ids are unchanged', () => {
    const connector = makeConnector();
    const row = { timestamp: '2026-01-15T10:00:00.000Z', span_id: 's1', attributes: baseAttrs };
    const posix = connector.mapRow(row, makeCtx(), { file: '/logs/copilot-chat.log', lineStartOffset: 0 });
    assert.equal(posix?.id, `local:${fileKeyOf('/logs/copilot-chat.log')}:s1`);
    const windows = connector.mapRow(row, makeCtx(), { file: 'C:\\logs\\otel.jsonl', lineStartOffset: 0 });
    assert.equal(windows?.id, `local:${fileKeyOf('C:/logs/otel.jsonl')}:s1`, 'backslashes are hashed as slashes');
  });

  it('falls back to "cp" fileKey for rows of a SQLite database (no file)', () => {
    const connector = makeConnector();
    const result = connector.mapRow(
      { timestamp: '2026-01-15T10:00:00.000Z', attributes: baseAttrs },
      makeCtx(),
    );
    assert.ok(result);
    assert.ok(result.id.includes(':cp:'), 'id should use "cp" fallback');
  });
});

describe('CopilotConnector.mapRow() — spans from the NDJSON tailer and the SQLite database', () => {
  const ISO = '2026-01-15T10:00:00.000Z';
  const src = { file: '/logs/otel.jsonl', lineStartOffset: 0 };
  const key = fileKeyOf('/logs/otel.jsonl');

  it('reads OTLP array attributes and flat-map attributes alike, in the same file', () => {
    const connector = makeConnector();
    const arrayForm = connector.mapRow({
      spanId: 'a', timestamp: ISO,
      attributes: [
        { key: 'gen_ai.request.model', value: { stringValue: 'gpt-4o' } },
        { key: 'gen_ai.usage.input_tokens', value: { intValue: '10' } },
      ],
    }, makeCtx(), src);
    const mapForm = connector.mapRow({ spanId: 'b', timestamp: ISO, attributes: { 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': 11 } }, makeCtx(), src);
    assert.deepEqual([arrayForm?.id, arrayForm?.promptTokens], [`local:${key}:a`, 10]);
    assert.deepEqual([mapForm?.id, mapForm?.promptTokens], [`local:${key}:b`, 11]);
  });

  it('parses number-like strings among numeric token attributes', () => {
    const result = makeConnector().mapRow(
      { spanId: 'a', timestamp: ISO, attributes: { 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': '55', 'gen_ai.usage.output_tokens': 6 } },
      makeCtx(),
      src,
    );
    assert.deepEqual([result?.promptTokens, result?.completionTokens], [55, 6]);
  });

  it('reads the span start from a nanosecond epoch given as a string, a number or a bigint, to the millisecond', () => {
    const connector = makeConnector();
    const model = { 'gen_ai.request.model': 'gpt-4o' };
    const ns = '1769932799999000000';
    assert.equal(connector.mapRow({ startTimeUnixNano: ns, attributes: model }, makeCtx())?.ts, 1769932799999);
    assert.equal(connector.mapRow({ startTimeUnixNano: BigInt(ns), attributes: model }, makeCtx())?.ts, 1769932799999);
    assert.equal(connector.mapRow({ startTimeUnixNano: 1.7e18, attributes: model }, makeCtx())?.ts, 1.7e12);
    assert.equal(connector.mapRow({ startTimeUnixNano: 'abc', attributes: model }, makeCtx()), null);
    assert.equal(connector.mapRow({ timestamp: 1700000000000n, attributes: model }, makeCtx())?.ts, 1700000000000);
  });

  it('timestamps without a zone are UTC, with an offset they are that instant', () => {
    const connector = makeConnector();
    const model = { 'gen_ai.request.model': 'gpt-4o' };
    const at = (timestamp: string) => connector.mapRow({ timestamp, attributes: model }, makeCtx())?.ts;
    assert.equal(at('2026-03-02 08:30:00.250'), Date.UTC(2026, 2, 2, 8, 30, 0, 250));
    assert.equal(at('2026-03-02T08:30:00-08:00'), Date.UTC(2026, 2, 2, 16, 30));
    assert.equal(at('2026-03-02T08:30:00Z'), Date.UTC(2026, 2, 2, 8, 30));
  });

  it('a span without a span id gets its line offset in the id, so same-millisecond spans do not collide (B7)', () => {
    const connector = makeConnector();
    const row = { timestamp: ISO, attributes: baseAttrs };
    const a = connector.mapRow(row, makeCtx(), { file: '/logs/otel.jsonl', lineStartOffset: 0 });
    const b = connector.mapRow(row, makeCtx(), { file: '/logs/otel.jsonl', lineStartOffset: 213 });
    assert.equal(a?.id, `local:${key}:${Date.parse(ISO)}:gpt-4o:0`);
    assert.equal(b?.id, `local:${key}:${Date.parse(ISO)}:gpt-4o:213`);
    // ...and re-reading the same line gives the same id.
    assert.equal(connector.mapRow(row, makeCtx(), { file: '/logs/otel.jsonl', lineStartOffset: 213 })?.id, b?.id);
    // A row without a file or an offset (a SQLite row) has neither.
    assert.equal(connector.mapRow(row, makeCtx())?.id, `local:cp:${Date.parse(ISO)}:gpt-4o`);
  });

  it('a span id, when there is one, is the whole key: ids do not change with the offset', () => {
    const connector = makeConnector();
    const row = { spanId: 's-1', timestamp: ISO, attributes: baseAttrs };
    assert.equal(
      connector.mapRow(row, makeCtx(), { file: '/logs/otel.jsonl', lineStartOffset: 0 })?.id,
      connector.mapRow(row, makeCtx(), { file: '/logs/otel.jsonl', lineStartOffset: 999 })?.id,
    );
  });
});
