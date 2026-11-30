import { strict as assert } from 'assert';
import { ClaudeCodeConnector } from '../../../src/extension-backend/ingest/ClaudeCodeConnector';
import type { IngestSink } from '../../../src/extension-backend/ingest/BaseFileConnector';
import { WorkspaceFolderMatcher } from '../../../src/extension-backend/ingest/WorkspaceFolderMatcher';
import type { IWorkspaceFolderMatcher } from '../../../src/extension-backend/ingest/WorkspaceFolderMatcher';
import type { ParseContext } from '../../../src/extension-backend/ingest/otelParse';
import type { RawEvent } from '../../../src/extension-backend/domain/contracts';

const noopMatcher: IWorkspaceFolderMatcher = { resolve: () => undefined };

const now = new Date('2026-01-15T10:00:00.000Z').getTime();

const sink: IngestSink = {
  insert: async () => ({ fresh: [] }),
  listIngestState: async () => [],
  setIngestState: async () => {},
};

function makeConnector(matcher?: IWorkspaceFolderMatcher): ClaudeCodeConnector {
  return new ClaudeCodeConnector(sink, matcher ?? noopMatcher);
}

function makeCtx(overrides?: Partial<ParseContext>): ParseContext {
  return { now, ...overrides };
}

function makeLine(overrides: Record<string, unknown>) {
  return {
    type: 'assistant',
    message: { model: 'claude-sonnet-4', usage: { input_tokens: 100, output_tokens: 50 } },
    timestamp: '2026-01-15T10:00:00.000Z',
    ...overrides,
  };
}

describe('ClaudeCodeConnector — lifecycle', () => {
  it('discover() returns an object with globs/allowedRoots/searchedDirs arrays', async () => {
    const connector = makeConnector();
    const result = await (connector as unknown as {
      discover(): Promise<{ globs: string[]; allowedRoots: string[]; searchedDirs: string[] }>;
    }).discover();
    assert.ok(Array.isArray(result.globs));
    assert.ok(Array.isArray(result.allowedRoots));
    assert.ok(Array.isArray(result.searchedDirs));
  });

  it('buildContext() sets no global surface (it is derived per row) and no prices', async () => {
    const connector = makeConnector();
    const ctx = await (connector as unknown as { buildContext(live: boolean): Promise<ParseContext> }).buildContext(false);
    assert.equal(ctx.surface, undefined);
    assert.ok(!('pricePerCredit' in ctx) && !('manifest' in ctx) && !('tokenPrices' in ctx));
  });

  it('buildContext() opens the live window only for a file that was read before', async () => {
    const connector = makeConnector();
    const build = (live: boolean) => (connector as unknown as { buildContext(l: boolean): Promise<ParseContext> }).buildContext(live);
    assert.equal((await build(false)).liveThresholdMs, undefined, 'first read: nothing is live');
    const live = await build(true);
    assert.ok(live.liveThresholdMs !== undefined && live.liveThresholdMs <= Date.now(), 'steady state: window is open');
  });

  it('only reads lines that carry usage', () => {
    const prefilter = (makeConnector() as unknown as { linePrefilter(): (b: Buffer) => boolean }).linePrefilter();
    assert.equal(prefilter(Buffer.from('{"type":"assistant","message":{"usage":{"input_tokens":1}}}')), true);
    assert.equal(prefilter(Buffer.from('{"type":"user","message":"hello"}')), false);
  });
});

describe('ClaudeCodeConnector — folder attribution', () => {
  function makeFolderConnector(folders: Array<{ name: string; fsPath: string }>) {
    const vscodeFolders = folders.map((f) => ({
      name: f.name,
      uri: { fsPath: f.fsPath },
    })) as unknown as ReadonlyArray<import('vscode').WorkspaceFolder>;
    return new ClaudeCodeConnector(sink, new WorkspaceFolderMatcher(() => vscodeFolders));
  }

  const UUID = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

  it('mapRow() uses folder name as repo when the session cwd is inside a folder', () => {
    const connector = makeFolderConnector([{ name: 'myproject', fsPath: '/home/user/myproject' }]);
    const result = connector.mapRow(makeLine({ sessionId: UUID, cwd: '/home/user/myproject/src' }), makeCtx());
    assert.ok(result);
    assert.equal(result.repo, 'myproject');
  });

  it('mapRow() picks the most specific folder for nested multi-root workspaces', () => {
    const connector = makeFolderConnector([
      { name: 'outer', fsPath: '/home/user/outer' },
      { name: 'inner', fsPath: '/home/user/outer/inner' },
    ]);
    const result = connector.mapRow(makeLine({ sessionId: UUID, cwd: '/home/user/outer/inner/pkg' }), makeCtx());
    assert.equal(result?.repo, 'inner');
  });

  describe('attribution liveness', () => {
    const ISO = '2026-01-15T10:00:00.000Z';
    const TS = Date.parse(ISO);

    it('marks cwd-resolved repos authoritative even on backfill (no liveThresholdMs)', () => {
      const connector = makeFolderConnector([{ name: 'myproject', fsPath: '/home/user/myproject' }]);
      const result = connector.mapRow(
        makeLine({ sessionId: UUID, cwd: '/home/user/myproject/sub' }),
        makeCtx({ repo: 'ctx-repo', branch: 'main' }),
      );
      assert.equal(result?.repo, 'myproject');
      assert.equal(result?.attribution, 'authoritative');
      // branch is always heuristic — never applied to backfill rows.
      assert.equal(result?.branch, null);
    });

    it('marks the ctx fallback heuristic, live rows only', () => {
      const connector = makeFolderConnector([{ name: 'myproject', fsPath: '/home/user/myproject' }]);
      const line = makeLine({ sessionId: UUID, cwd: '/elsewhere' });
      const live = connector.mapRow(line, makeCtx({ repo: 'ctx-repo', branch: 'main', liveThresholdMs: TS - 1000 }));
      assert.equal(live?.repo, 'ctx-repo');
      assert.equal(live?.attribution, 'heuristic');
      assert.equal(live?.branch, 'main');

      const backfill = connector.mapRow(line, makeCtx({ repo: 'ctx-repo', branch: 'main' }));
      assert.equal(backfill?.repo, null);
      assert.equal(backfill?.attribution, null);
      assert.equal(backfill?.branch, null);
    });
  });

  it('applies the active-editor language to live rows only (logs carry none)', () => {
    const connector = makeFolderConnector([{ name: 'myproject', fsPath: '/home/user/myproject' }]);
    const line = makeLine({ sessionId: UUID, cwd: '/home/user/myproject' });
    const live = connector.mapRow(line, makeCtx({ language: 'rust', liveThresholdMs: now - 1 }));
    assert.equal(live?.language, 'rust');
    const backfill = connector.mapRow(line, makeCtx({ language: 'rust' }));
    assert.equal(backfill?.language, null);
  });

  it('mapRow() falls back to ctx.repo when the cwd is outside every folder', () => {
    const connector = makeFolderConnector([{ name: 'myproject', fsPath: '/home/user/myproject' }]);
    const result = connector.mapRow(makeLine({ sessionId: UUID, cwd: '/home/user/other' }), makeCtx({ repo: 'ctx-repo', liveThresholdMs: 0 }));
    assert.equal(result?.repo, 'ctx-repo');
  });

  it('mapRow() skips folder matching when cwd is absent', () => {
    const connector = makeFolderConnector([{ name: 'myproject', fsPath: '/tmp/x' }]);
    const result = connector.mapRow(makeLine({ sessionId: UUID }), makeCtx({ repo: 'fallback', liveThresholdMs: 0 }));
    assert.equal(result?.repo, 'fallback');
  });

  it('mapRow() falls back to ctx.repo with no workspace folders at all', () => {
    const connector = new ClaudeCodeConnector(sink, new WorkspaceFolderMatcher(() => []));
    const result = connector.mapRow(makeLine({ sessionId: UUID, cwd: '/home/user/myproject' }), makeCtx({ repo: 'fallback', liveThresholdMs: 0 }));
    assert.equal(result?.repo, 'fallback');
  });
});

describe('ClaudeCodeConnector.mapRow()', () => {
  it('returns null for non-assistant rows', () => {
    assert.equal(makeConnector().mapRow({ type: 'user', message: 'hello' }, makeCtx()), null);
  });

  it('returns null when usage is absent', () => {
    const result = makeConnector().mapRow(
      { type: 'assistant', message: { model: 'claude-sonnet-4' }, timestamp: '2026-01-15T10:00:00.000Z' },
      makeCtx(),
    );
    assert.equal(result, null);
  });

  it('returns null when model is absent', () => {
    const result = makeConnector().mapRow(
      { type: 'assistant', usage: { input_tokens: 10, output_tokens: 5 }, timestamp: '2026-01-15T10:00:00.000Z' },
      makeCtx(),
    );
    assert.equal(result, null);
  });

  it('extracts a row: the logged model spelling, one request, the stored columns and no price', () => {
    const result = makeConnector().mapRow(makeLine({}), makeCtx());
    assert.deepEqual(result, {
      id: result!.id, ts: Date.parse('2026-01-15T10:00:00.000Z'), modelId: 'claude-sonnet-4', surface: 'chat', source: 'claude-code',
      repo: null, branch: null, attribution: null, language: null, requests: 1,
      promptTokens: 100, completionTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0, thinkingTokens: 0,
    } satisfies RawEvent);
    assert.ok(!('credits' in result!) && !('cost' in result!) && !('costByCategory' in result!) && !('estimated' in result!));
  });

  describe('the usage shape current Claude Code writes', () => {
    const usageLine = (usage: Record<string, unknown>) => makeLine({ message: { model: 'claude-sonnet-4', usage } });
    // Taken from a real session log: the cache write carries its lifetime and the thinking tokens sit in output_tokens_details.
    const real = {
      input_tokens: 2, cache_creation_input_tokens: 24951, cache_read_input_tokens: 59898, output_tokens: 338,
      output_tokens_details: { thinking_tokens: 121 },
      cache_creation: { ephemeral_1h_input_tokens: 24951, ephemeral_5m_input_tokens: 0 },
    };

    it('records the 1-hour part of the cache write, and the thinking part of the output', () => {
      const row = makeConnector().mapRow(usageLine(real), makeCtx())!;
      assert.equal(row.cacheCreationTokens, 24951);
      assert.equal(row.cacheCreation1hTokens, 24951);
      assert.equal(row.completionTokens, 338, 'the output stays whole: thinking is a part of it');
      assert.equal(row.thinkingTokens, 121);
    });

    it('splits a mixed write, takes the total from the object when the flat field is missing, and caps the 1-hour part at the total', () => {
      const mixed = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 400 } };
      const a = makeConnector().mapRow(usageLine(mixed), makeCtx())!;
      assert.deepEqual([a.cacheCreationTokens, a.cacheCreation1hTokens], [500, 400]);
      const objectOnly = { input_tokens: 1, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 400 } };
      const b = makeConnector().mapRow(usageLine(objectOnly), makeCtx())!;
      assert.deepEqual([b.cacheCreationTokens, b.cacheCreation1hTokens], [500, 400]);
      const capped = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 400 } };
      assert.equal(makeConnector().mapRow(usageLine(capped), makeCtx())!.cacheCreation1hTokens, 50);
    });

    it('without the lifetime object (older logs) the field is absent: every write is a default 5-minute one', () => {
      const row = makeConnector().mapRow(usageLine({ input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 500 }), makeCtx())!;
      assert.equal(row.cacheCreationTokens, 500);
      assert.ok(!('cacheCreation1hTokens' in row));
      const junk = makeConnector().mapRow(usageLine({ input_tokens: 1, output_tokens: 1, cache_creation: ['x'], output_tokens_details: 'x' }), makeCtx())!;
      assert.deepEqual([junk.cacheCreationTokens, junk.thinkingTokens], [0, 0]);
    });
  });

  it('gives two same-session/model/ms turns distinct ids via uuid', () => {
    const connector = makeConnector();
    const sessionId = 'abcd1234-0000-0000-0000-000000000000';
    const a = connector.mapRow(makeLine({ sessionId, uuid: 'uuid-a' }), makeCtx());
    const b = connector.mapRow(makeLine({ sessionId, uuid: 'uuid-b' }), makeCtx());
    assert.ok(a && b);
    assert.notEqual(a.id, b.id, 'distinct uuids must yield distinct ids');
  });

  it('reuses the same id for the same uuid (re-ingest dedups)', () => {
    const connector = makeConnector();
    const line = makeLine({ sessionId: 'abcd1234', uuid: 'stable-uuid' });
    assert.equal(connector.mapRow(line, makeCtx())!.id, connector.mapRow(line, makeCtx())!.id);
  });

  it('falls back to requestId when uuid is absent', () => {
    const connector = makeConnector();
    const a = connector.mapRow(makeLine({ requestId: 'req-1' }), makeCtx());
    const b = connector.mapRow(makeLine({ requestId: 'req-2' }), makeCtx());
    assert.notEqual(a!.id, b!.id);
  });

  it('uses top-level usage when usage is not inside message', () => {
    const row = { type: 'assistant', model: 'claude-haiku-4', usage: { input_tokens: 80, output_tokens: 40 }, timestamp: '2026-01-15T10:00:00.000Z' };
    assert.equal(makeConnector().mapRow(row, makeCtx())?.modelId, 'claude-haiku-4');
  });

  it('uses model from row level when not in message', () => {
    const row = { type: 'assistant', model: 'claude-opus-4', message: { usage: { input_tokens: 10, output_tokens: 5 } }, timestamp: '2026-01-15T10:00:00.000Z' };
    assert.equal(makeConnector().mapRow(row, makeCtx())?.modelId, 'claude-opus-4');
  });

  it('skips rows with an unparseable timestamp (would mis-bucket into "now")', () => {
    assert.equal(makeConnector().mapRow(makeLine({ timestamp: 'garbage' }), makeCtx()), null);
  });

  it('skips rows whose timestamp is an object', () => {
    assert.equal(makeConnector().mapRow(makeLine({ timestamp: { value: 1 } }), makeCtx()), null);
  });

  it('handles numeric timestamp', () => {
    const ts = 1700000000000;
    assert.equal(makeConnector().mapRow(makeLine({ timestamp: ts }), makeCtx())?.ts, ts);
  });

  it('uses message-level timestamp when no top-level timestamp', () => {
    const row = {
      type: 'assistant',
      message: { model: 'claude-sonnet-4', usage: { input_tokens: 10, output_tokens: 5 }, timestamp: '2026-01-15T10:00:00.000Z' },
    };
    assert.ok(makeConnector().mapRow(row, makeCtx())!.ts > 0);
  });

  it('includes repo and branch from ctx for live rows', () => {
    const connector = makeConnector();
    assert.equal(connector.mapRow(makeLine({}), makeCtx({ repo: 'org/repo', liveThresholdMs: 0 }))?.repo, 'org/repo');
    assert.equal(connector.mapRow(makeLine({}), makeCtx({ branch: 'main', liveThresholdMs: 0 }))?.branch, 'main');
  });

  it('ctx.surface overrides the per-row surface', () => {
    const connector = makeConnector();
    assert.equal(connector.mapRow(makeLine({}), makeCtx({ surface: 'agent' }))?.surface, 'agent');
    assert.equal(connector.mapRow(makeLine({}), makeCtx({ surface: 'chat' }))?.surface, 'chat');
  });

  it('derives surface per row when ctx.surface is absent: plain reply is chat', () => {
    assert.equal(makeConnector().mapRow(makeLine({}), makeCtx())?.surface, 'chat');
  });

  it('skips a line with no token counts (nothing to count)', () => {
    const row = { type: 'assistant', model: 'claude-sonnet-4', usage: {}, timestamp: '2026-01-15T10:00:00.000Z' };
    assert.equal(makeConnector().mapRow(row, makeCtx()), null);
  });

  it('converts string token values via num()', () => {
    const row = { type: 'assistant', message: { model: 'claude-sonnet-4', usage: { input_tokens: '100', output_tokens: '50' } }, timestamp: '2026-01-15T10:00:00.000Z' };
    const result = makeConnector().mapRow(row, makeCtx());
    assert.equal(result?.promptTokens, 100);
    assert.equal(result?.completionTokens, 50);
  });

  it('rejects negative token counts — stored as NULL', () => {
    const row = { type: 'assistant', message: { model: 'claude-sonnet-4', usage: { input_tokens: -100, output_tokens: 50 } }, timestamp: '2026-01-15T10:00:00.000Z' };
    const result = makeConnector().mapRow(row, makeCtx());
    assert.equal(result?.promptTokens, null);
    assert.equal(result?.completionTokens, 50);
  });

  it('keeps cache and thinking tokens (the store has columns for them)', () => {
    const usage = { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, thinking_tokens: 80 };
    const result = makeConnector().mapRow({ type: 'assistant', message: { model: 'claude-sonnet-4', usage }, timestamp: '2026-01-15T10:00:00.000Z' }, makeCtx());
    assert.equal(result?.cacheCreationTokens, 200);
    assert.equal(result?.cacheReadTokens, 3000);
    assert.equal(result?.thinkingTokens, 80);
    const alt = makeConnector().mapRow({ type: 'assistant', message: { model: 'claude-sonnet-4', usage: { prompt_tokens: 7, completion_tokens: 3, output_thinking_tokens: 2 } }, timestamp: '2026-01-15T10:00:00.000Z' }, makeCtx());
    assert.deepEqual([alt?.promptTokens, alt?.completionTokens, alt?.thinkingTokens], [7, 3, 2]);
  });

  it('stores 0 for cache/thinking tokens a line does not report, and NULL for prompt/completion', () => {
    const result = makeConnector().mapRow({ type: 'assistant', message: { model: 'claude-sonnet-4', usage: { output_tokens: 50 } }, timestamp: '2026-01-15T10:00:00.000Z' }, makeCtx());
    assert.deepEqual(
      [result?.promptTokens, result?.completionTokens, result?.cacheCreationTokens, result?.cacheReadTokens, result?.thinkingTokens],
      [null, 50, 0, 0, 0],
    );
  });

  it('includes sessionId in event id for uniqueness', () => {
    const result = makeConnector().mapRow(makeLine({ sessionId: 'abc12345-0000-0000-0000-deadbeef1234' }), makeCtx());
    assert.ok(result!.id.includes('ef1234:'), 'event id should include last 8 chars of sessionId');
  });

  it('falls back to "cc" in id when sessionId is absent', () => {
    assert.ok(makeConnector().mapRow(makeLine({}), makeCtx())!.id.startsWith('claude-code:cc:'));
  });
});

describe('ClaudeCodeConnector.mapRow() — streamed messages, surface, branch', () => {
  const ISO = '2026-01-15T10:00:00.000Z';
  const withMsg = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: 'assistant',
    timestamp: ISO,
    message: { model: 'claude-sonnet-4', usage: { input_tokens: 100, output_tokens: 50 }, ...message },
    ...extra,
  });

  it('keys the id on message.id + requestId, independent of session and uuid (resumed history is not double counted)', () => {
    const connector = makeConnector();
    const a = connector.mapRow(withMsg({ id: 'msg_1' }, { requestId: 'req_1', sessionId: 'aaaaaaaa-1', uuid: 'u1' }), makeCtx());
    const b = connector.mapRow(withMsg({ id: 'msg_1' }, { requestId: 'req_1', sessionId: 'bbbbbbbb-2', uuid: 'u2' }), makeCtx());
    assert.ok(a && b);
    assert.equal(a.id, 'claude-code:msg_1:req_1');
    assert.equal(b.id, a.id);
    const c = connector.mapRow(withMsg({ id: 'msg_2' }, { requestId: 'req_1' }), makeCtx());
    assert.notEqual(c?.id, a.id);
  });

  it('uses message.id alone when the line has no requestId', () => {
    assert.equal(makeConnector().mapRow(withMsg({ id: 'msg_9' }), makeCtx())?.id, 'claude-code:msg_9');
  });

  it('skips <synthetic> model lines and lines with zero total tokens', () => {
    const connector = makeConnector();
    assert.equal(connector.mapRow(withMsg({ model: '<synthetic>' }), makeCtx()), null);
    assert.equal(
      connector.mapRow(withMsg({ usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 } }), makeCtx()),
      null,
    );
    assert.ok(connector.mapRow(withMsg({ usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 7 } }), makeCtx()));
  });

  describe('surface per row', () => {
    const toolUse = { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} };
    it('tool_use content is agent work', () => {
      const r = makeConnector().mapRow(withMsg({ content: [{ type: 'text', text: 'ok' }, toolUse] }), makeCtx());
      assert.equal(r?.surface, 'agent');
    });
    it('sidechain (sub-agent) lines are agent work', () => {
      assert.equal(makeConnector().mapRow(withMsg({}, { isSidechain: true }), makeCtx())?.surface, 'agent');
    });
    it('plain text replies, and content that is not a block array, are chat', () => {
      const connector = makeConnector();
      assert.equal(connector.mapRow(withMsg({ content: [{ type: 'text', text: 'hello' }] }, { isSidechain: false }), makeCtx())?.surface, 'chat');
      assert.equal(connector.mapRow(withMsg({ content: 'plain text' }), makeCtx())?.surface, 'chat');
      assert.equal(connector.mapRow(withMsg({ content: [null, 3, 'x'] }), makeCtx())?.surface, 'chat');
    });
  });

  describe('gitBranch', () => {
    it('is the authoritative branch, valid for backfill rows too', () => {
      const r = makeConnector().mapRow(withMsg({}, { gitBranch: 'feature/login' }), makeCtx({ branch: 'heuristic-branch' }));
      assert.equal(r?.branch, 'feature/login');
      assert.equal(r?.attribution, 'authoritative');
    });
    it('beats the live heuristic branch', () => {
      const r = makeConnector().mapRow(withMsg({}, { gitBranch: 'a' }), makeCtx({ branch: 'b', liveThresholdMs: 0 }));
      assert.equal(r?.branch, 'a');
    });
    it('keeps a heuristic repo marked heuristic even with a line branch', () => {
      const r = makeConnector().mapRow(withMsg({}, { gitBranch: 'a' }), makeCtx({ repo: 'ctx-repo', liveThresholdMs: 0 }));
      assert.equal(r?.repo, 'ctx-repo');
      assert.equal(r?.attribution, 'heuristic');
    });
  });

  describe('mergeDuplicate()', () => {
    const merge = (a: RawEvent | null, b: RawEvent | null): RawEvent =>
      (makeConnector() as unknown as { mergeDuplicate(x: RawEvent, y: RawEvent): RawEvent }).mergeDuplicate(a!, b!);

    it('keeps the max per usage field, the later ts, and agent if any line is', () => {
      const connector = makeConnector();
      const first = connector.mapRow(withMsg({ id: 'm', usage: { input_tokens: 100, output_tokens: 5 } }, { requestId: 'r' }), makeCtx());
      const second = connector.mapRow(
        withMsg(
          { id: 'm', usage: { input_tokens: 100, output_tokens: 80, cache_read_input_tokens: 300 }, content: [{ type: 'tool_use', id: 't', name: 'x', input: {} }] },
          { requestId: 'r', timestamp: '2026-01-15T10:00:05.000Z' },
        ),
        makeCtx(),
      );
      const merged = merge(first, second);
      assert.equal(merged.promptTokens, 100);
      assert.equal(merged.completionTokens, 80);
      assert.equal(merged.cacheReadTokens, 300);
      assert.equal(merged.ts, Date.parse('2026-01-15T10:00:05.000Z'));
      assert.equal(merged.surface, 'agent');
      assert.equal(merged.id, first!.id);
    });

    it('is order-independent for usage (a smaller later line cannot shrink it)', () => {
      const connector = makeConnector();
      const big = connector.mapRow(withMsg({ id: 'm', usage: { input_tokens: 10, output_tokens: 90 } }, { requestId: 'r' }), makeCtx());
      const small = connector.mapRow(withMsg({ id: 'm', usage: { input_tokens: 10, output_tokens: 20 } }, { requestId: 'r' }), makeCtx());
      assert.equal(merge(big, small).completionTokens, 90);
      assert.equal(merge(small, big).completionTokens, 90);
    });
  });
});
