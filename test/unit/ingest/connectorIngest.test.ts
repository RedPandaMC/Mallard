import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ClaudeCodeConnector } from '../../../src/extension-backend/ingest/ClaudeCodeConnector';
import { CopilotConnector } from '../../../src/extension-backend/ingest/CopilotConnector';
import { NoopFsWatcher } from '../../../src/extension-backend/ingest/IFsWatcher';
import type { ParseContext } from '../../../src/extension-backend/ingest/otelParse';
import { parseTimestamp } from '../../../src/extension-backend/ingest/connectorUtils';
import type { RawEvent } from '../../../src/extension-backend/domain/contracts';
import { createPricer } from '../../../src/extension-backend/domain/pricing';
import { SqliteEventStore } from '../../../src/extension-backend/store/sqlite/SqliteEventStore';
import { createIngestSink } from '../../../src/extension-backend/wiring/ingestSink';
import { FROZEN } from '../../golden/frozen';

/**
 * End-to-end ingest over real temp files: connector -> tailer -> store -> read
 * back. It is the path the stubbed connector tests cannot see (time zones,
 * byte offsets across passes, streamed-message upserts, live attribution).
 */

const NO_WORKSPACE = { resolve: () => undefined };
const silent = { debug() {}, info() {}, warn() {}, error() {} };

/** Connector pointed at a temp dir instead of ~/.claude/projects, with a fixed editor state. */
class TempDirConnector extends ClaudeCodeConnector {
  constructor(store: SqliteEventStore, private readonly dir: string, private readonly editor: Partial<ParseContext> = {}) {
    super(createIngestSink(store, {}, silent), NO_WORKSPACE, new NoopFsWatcher(), silent);
  }
  protected override async discover(): Promise<{ globs: string[]; allowedRoots: string[]; searchedDirs: string[] }> {
    return { globs: [`${this.dir.replace(/\\/g, '/')}/**/*.jsonl`], allowedRoots: [this.dir], searchedDirs: [this.dir] };
  }
  protected override async buildContext(live: boolean): Promise<ParseContext> {
    return { ...(await super.buildContext(live)), ...this.editor };
  }
}

async function stored(store: SqliteEventStore): Promise<RawEvent[]> {
  const out: RawEvent[] = [];
  for await (const chunk of store.exportRows()) out.push(...chunk);
  return out.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
}

const line = (o: Record<string, unknown>): string => JSON.stringify(o);

function assistant(over: Record<string, unknown> & { message?: Record<string, unknown> }): Record<string, unknown> {
  const { message, ...rest } = over;
  return {
    type: 'assistant',
    timestamp: '2026-01-01T12:00:00.123Z',
    sessionId: 'aaaaaaaa-0000-0000-0000-000000000001',
    requestId: 'req_1',
    message: {
      id: 'msg_1',
      model: 'claude-sonnet-4-5-20250929',
      content: [{ type: 'text', text: 'hi' }],
      usage: { input_tokens: 10, output_tokens: 5 },
      ...message,
    },
    ...rest,
  };
}

async function withTz<T>(tz: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env['TZ'];
  process.env['TZ'] = tz;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env['TZ'];
    else process.env['TZ'] = prev;
  }
}

async function withStore<T>(fn: (store: SqliteEventStore, dir: string) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-ingest-'));
  const logs = path.join(root, 'logs');
  await fs.mkdir(logs);
  const store = await SqliteEventStore.open(path.join(root, 'db'));
  try {
    return await fn(store, logs);
  } finally {
    await store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

const EPOCH = Date.parse('2026-01-01T12:00:00.123Z');

describe('ingest through the tailer and the SQLite store (real files)', () => {
  for (const tz of ['America/Los_Angeles', 'Pacific/Auckland', 'Asia/Kolkata']) {
    describe(`TZ=${tz}`, () => {
      it('stores the UTC instant of an ISO "Z" timestamp, not a UTC-offset-shifted one', async () => {
        await withTz(tz, () => withStore(async (store, dir) => {
          await fs.writeFile(path.join(dir, 's.jsonl'), line(assistant({})) + '\n');
          await new TempDirConnector(store, dir).start();
          assert.equal((await stored(store))[0]!.ts, EPOCH);
        }));
      });

      it('resumes by byte offset: no off-by-offset skips or re-reads, whatever the zone', async () => {
        await withTz(tz, () => withStore(async (store, dir) => {
          const file = path.join(dir, 's.jsonl');
          const at = (iso: string, id: string) => line(assistant({ timestamp: iso, requestId: id, message: { id } })) + '\n';
          await fs.writeFile(file, at('2026-01-01T11:00:00.000Z', 'before') + at('2026-01-01T12:00:00.123Z', 'edge'));
          const connector = new TempDirConnector(store, dir);
          await connector.start();
          // A line OLDER than everything stored, appended later (a late flush): the old timestamp
          // watermark skipped it forever; a byte offset reads it.
          await fs.appendFile(file, at('2026-01-01T10:00:00.000Z', 'late') + at('2026-01-01T13:00:00.000Z', 'after'));
          await connector.start();
          assert.deepEqual((await stored(store)).map((e) => e.id), [
            'claude-code:late:late', 'claude-code:before:before', 'claude-code:edge:edge', 'claude-code:after:after',
          ]);
        }));
      });

      it('parseTimestamp reads a naive timestamp as UTC', async () => {
        await withTz(tz, async () => {
          assert.equal(parseTimestamp({ timestamp: '2026-01-01 12:00:00.123' }), EPOCH);
          assert.equal(parseTimestamp({ timestamp: '2026-01-01T12:00:00.123' }), EPOCH);
          assert.equal(parseTimestamp({ timestamp: '2026-01-01T14:00:00.123+02:00' }), EPOCH);
          assert.equal(parseTimestamp({ timestamp: '2026-01-01 04:00:00.123-08' }), EPOCH);
        });
      });
    });
  }

  it('collapses a streamed message and a resumed-session replay into one row with max usage', async () => {
    await withStore(async (store, dir) => {
      const first = assistant({ timestamp: '2026-01-01T12:00:00.000Z', uuid: 'u1' });
      const second = assistant({
        timestamp: '2026-01-01T12:00:01.000Z',
        uuid: 'u2',
        message: {
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }],
          usage: { input_tokens: 10, output_tokens: 42 },
        },
      });
      const third = assistant({ timestamp: '2026-01-01T12:00:02.000Z', uuid: 'u3', message: { usage: { input_tokens: 10, output_tokens: 20 } } });
      await fs.writeFile(path.join(dir, 'a.jsonl'), [first, second, third].map(line).join('\n') + '\n');
      // Resumed session: same history replayed under a new sessionId in a new file.
      const replay = [first, second, third].map((l) => ({ ...l, sessionId: 'bbbbbbbb-0000-0000-0000-000000000002' }));
      await fs.writeFile(path.join(dir, 'b.jsonl'), replay.map(line).join('\n') + '\n');

      const connector = new TempDirConnector(store, dir);
      await connector.start();
      const events = await stored(store);
      assert.equal(events.length, 1, 'one API message is one row');
      const ev = events[0]!;
      assert.equal(ev.id, 'claude-code:msg_1:req_1', 'id is message.id:requestId — no session in it');
      assert.equal(ev.promptTokens, 10);
      assert.equal(ev.completionTokens, 42, 'max of the cumulative usage');
      assert.equal(ev.surface, 'agent', 'a tool_use block in any line makes the message agent work');
      // Priced at read time from the merged (max) tokens, not the first line's.
      assert.ok(Math.abs(createPricer(FROZEN)(ev).cost - (10 * 3e-6 + 42 * 15e-6)) < 1e-12);

      // A later ingest finds nothing new and does not double count.
      await connector.start();
      assert.equal((await stored(store)).length, 1);
    });
  });

  it('a later pass raises a message stored earlier, including across batches of one pass (streamed usage grows)', async () => {
    await withStore(async (store, dir) => {
      const file = path.join(dir, 's.jsonl');
      await fs.writeFile(file, line(assistant({ message: { usage: { input_tokens: 10, output_tokens: 5 } } })) + '\n');
      const connector = new TempDirConnector(store, dir);
      await connector.start();
      assert.equal((await stored(store))[0]!.completionTokens, 5);
      assert.equal((await stored(store))[0]!.surface, 'chat');

      // 600 other lines separate the next lines of the message: they land in later tailer batches (500 lines).
      const filler = Array.from({ length: 600 }, (_, i) =>
        line(assistant({ requestId: `r${i}`, message: { id: `m${i}`, usage: { input_tokens: 1, output_tokens: 1 } } }))).join('\n');
      const grown = assistant({
        message: { usage: { input_tokens: 10, output_tokens: 400 }, content: [{ type: 'tool_use', id: 't', name: 'x', input: {} }] },
      });
      await fs.appendFile(file, `${filler}\n${line(grown)}\n`);
      await connector.start();
      const events = await stored(store);
      assert.equal(events.length, 601);
      const msg = events.find((e) => e.id === 'claude-code:msg_1:req_1')!;
      assert.deepEqual([msg.completionTokens, msg.surface], [400, 'agent']);
    });
  });

  it('skips <synthetic> and zero-token lines, uses gitBranch authoritatively, and derives surface per row', async () => {
    await withStore(async (store, dir) => {
      const lines = [
        assistant({ requestId: 'r_synth', message: { id: 'm_synth', model: '<synthetic>' } }),
        assistant({ requestId: 'r_zero', message: { id: 'm_zero', usage: { input_tokens: 0, output_tokens: 0 } } }),
        assistant({ requestId: 'r_chat', message: { id: 'm_chat' }, gitBranch: 'feature/x', timestamp: '2026-01-01T12:00:01.000Z' }),
        assistant({ requestId: 'r_side', message: { id: 'm_side' }, isSidechain: true, timestamp: '2026-01-01T12:00:02.000Z' }),
        // A user line whose content is a plain string next to array-content lines (no `usage`: never parsed).
        { type: 'user', timestamp: '2026-01-01T12:00:03.000Z', message: { role: 'user', content: 'hello' } },
        'this is not json {"usage":',
      ];
      await fs.writeFile(path.join(dir, 's.jsonl'), lines.map((l) => (typeof l === 'string' ? l : line(l))).join('\n') + '\n');
      await new TempDirConnector(store, dir).start();
      const byId = new Map((await stored(store)).map((e) => [e.id, e]));
      assert.deepEqual([...byId.keys()].sort(), ['claude-code:m_chat:r_chat', 'claude-code:m_side:r_side']);
      const chat = byId.get('claude-code:m_chat:r_chat')!;
      assert.equal(chat.surface, 'chat');
      assert.equal(chat.branch, 'feature/x');
      assert.equal(chat.attribution, 'authoritative');
      assert.equal(byId.get('claude-code:m_side:r_side')!.surface, 'agent');
    });
  });

  it('prices from the bundled Claude list prices at read time, never the Copilot credit multiplier, without a price feed', async () => {
    await withStore(async (store, dir) => {
      await fs.writeFile(
        path.join(dir, 's.jsonl'),
        line(assistant({ message: { usage: { input_tokens: 1_000_000, output_tokens: 0 } } })) + '\n',
      );
      await new TempDirConnector(store, dir).start();
      const [ev] = await stored(store);
      const noFeed = { ...FROZEN, tokenPrices: undefined };
      // claude-sonnet-4.5 = 6 Copilot credits x $0.04 = $0.24 under a credit price; Anthropic's list price for 1M input tokens is $3.
      assert.ok(Math.abs(createPricer(noFeed)(ev!).cost - 3) < 1e-9);
      // ...and a new feed reprices the same stored row.
      const pricier = { ...FROZEN, tokenPrices: { 'claude-sonnet-4.5': { input: 4e-6, output: 20e-6 } } };
      assert.ok(Math.abs(createPricer(pricier)(ev!).cost - 4) < 1e-9);
    });
  });

  describe('live attribution: a file with an ingest_state row, rows within the live window', () => {
    it('the backfill is never attributed to the active editor, a later live line is, and stored rows are never relabelled', async () => {
      await withStore(async (store, dir) => {
        const file = path.join(dir, 's.jsonl');
        const recent = (offsetMs: number): string => new Date(Date.now() - offsetMs).toISOString();
        await fs.writeFile(file, line(assistant({ timestamp: recent(60_000), requestId: 'r1', message: { id: 'm1' } })) + '\n');
        const connector = new TempDirConnector(store, dir, { repo: 'ide-repo', branch: 'ide-branch', language: 'typescript' });
        await connector.start();
        const [backfill] = await stored(store);
        assert.deepEqual([backfill!.repo, backfill!.branch, backfill!.language, backfill!.attribution], [null, null, null, null]);

        await fs.appendFile(file, line(assistant({ timestamp: recent(1_000), requestId: 'r2', message: { id: 'm2' } })) + '\n');
        await connector.start();
        const byId = new Map((await stored(store)).map((e) => [e.id, e]));
        const live = byId.get('claude-code:m2:r2')!;
        assert.deepEqual([live.repo, live.branch, live.language, live.attribution], ['ide-repo', 'ide-branch', 'typescript', 'heuristic']);
        assert.equal(byId.get('claude-code:m1:r1')!.repo, null, 'the earlier row keeps its (absent) attribution');

        // The file is rewritten (a new head): every line is read again, now with the file "live", but a
        // stored row is never relabelled by the heuristic.
        await fs.writeFile(file, `{"rewritten":true}\n${await fs.readFile(file, 'utf8')}`);
        await connector.start();
        const again = await stored(store);
        assert.equal(again.length, 2);
        assert.equal(again.find((e) => e.id === 'claude-code:m1:r1')!.repo, null);
      });
    });
  });

  describe('Copilot OTel spans (NDJSON)', () => {
    class OtelConnector extends CopilotConnector {
      constructor(store: SqliteEventStore, file: string) {
        super(createIngestSink(store, {}, silent), () => ({ kind: 'ndjson', path: file }), [], new NoopFsWatcher(), silent);
      }
    }

    it('reads array and map attribute shapes, number-like strings, and same-millisecond spans without a span id, from one file', async () => {
      await withStore(async (store, dir) => {
        const file = path.join(dir, 'otel.jsonl');
        const same = { name: 'chat', startTimeUnixNano: '1767870000000000000', attributes: [
          { key: 'gen_ai.request.model', value: { stringValue: 'gpt-4o' } },
          { key: 'gen_ai.usage.input_tokens', value: { intValue: '40' } },
        ] };
        await fs.writeFile(file, [
          line({ spanId: 'a', timestamp: '2026-03-04T10:00:00.000Z', attributes: [{ key: 'gen_ai.request.model', value: { stringValue: 'gpt-4o' } }, { key: 'gen_ai.usage.input_tokens', value: { intValue: '10' } }] }),
          line({ spanId: 'b', timestamp: '2026-03-04T10:01:00.000Z', attributes: { 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': '55', 'gen_ai.usage.output_tokens': 6 } }),
          line(same),
          line({ ...same, attributes: [...same.attributes.slice(0, 1), { key: 'gen_ai.usage.input_tokens', value: { intValue: '41' } }] }),
        ].join('\n') + '\n');
        await new OtelConnector(store, file).start();
        const events = await stored(store);
        assert.equal(events.length, 4, 'nothing collides, nothing is dropped');
        assert.deepEqual(events.map((e) => e.promptTokens).sort((x, y) => (x ?? 0) - (y ?? 0)), [10, 40, 41, 55]);
        assert.equal(events.find((e) => e.id.endsWith(':b'))!.completionTokens, 6);
      });
    });
  });
});
