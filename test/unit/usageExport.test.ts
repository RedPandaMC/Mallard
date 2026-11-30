import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { RawEvent } from '../../src/extension-backend/domain/contracts';
import { createPricer, priceUsage } from '../../src/extension-backend/domain/pricing';
import { csvCell, csvHeader, EXPORT_COLUMNS, exportUsageData, renderRows } from '../../src/extension-backend/export/usageExport';
import { MemoryEventStore } from '../../src/extension-backend/store/MemoryEventStore';
import { FROZEN } from '../golden/frozen';
import { makeRaw } from './helpers';

/** A minimal CSV reader (quoted fields, doubled quotes, embedded commas and line breaks). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  return rows;
}

describe('"Export usage data" (CSV and JSON)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-export-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const rows: RawEvent[] = [
    makeRaw({ id: 'old', ts: 1_000, modelId: 'gpt-4o', promptTokens: 100, completionTokens: 40, language: 'typescript', repo: 'alpha', branch: 'main', attribution: 'authoritative' }),
    makeRaw({ id: 'new, "quoted"', ts: 3_000, source: 'claude-code', surface: 'agent', modelId: 'claude-sonnet-4-5-20250929', promptTokens: 1000, completionTokens: 200, cacheReadTokens: 5000, cacheCreationTokens: 300, thinkingTokens: 70 }),
    makeRaw({ id: 'credits-only', ts: 2_000, modelId: 'gpt-4.1', requests: 3 }),
  ];

  async function seeded(): Promise<MemoryEventStore> {
    const store = new MemoryEventStore();
    await store.insert(rows);
    return store;
  }

  it('keeps the original columns in their order, then adds requests, the token counts and the 1-hour cache-write part', () => {
    assert.deepEqual([...EXPORT_COLUMNS].slice(0, 15), [
      'id', 'ts', 'modelId', 'surface', 'source', 'credits', 'cost', 'promptTokens', 'completionTokens', 'estimated',
      'repo', 'costByCategory', 'branch', 'attribution', 'language',
    ]);
    assert.deepEqual([...EXPORT_COLUMNS].slice(15), ['requests', 'cacheReadTokens', 'cacheCreationTokens', 'thinkingTokens', 'cacheCreation1hTokens']);
    assert.equal(csvHeader(), `${EXPORT_COLUMNS.join(',')}\n`);
  });

  it('writes a CSV, newest first, priced with the current prices, nulls empty, awkward ids quoted', async () => {
    const file = path.join(dir, 'usage.csv');
    assert.equal(await exportUsageData(file, 'csv', await seeded(), FROZEN), 3);
    const [header, ...data] = parseCsv(await fs.readFile(file, 'utf8'));
    assert.deepEqual(header, [...EXPORT_COLUMNS]);
    assert.deepEqual(data.map((r) => r[0]), ['new, "quoted"', 'credits-only', 'old']);
    const col = (r: string[], name: (typeof EXPORT_COLUMNS)[number]): string => r[EXPORT_COLUMNS.indexOf(name)]!;
    const newest = data[0]!;
    const priced = priceUsage(rows[1]!, FROZEN);
    assert.equal(Number(col(newest, 'credits')), priced.credits);
    assert.equal(Number(col(newest, 'cost')), priced.cost);
    assert.deepEqual(JSON.parse(col(newest, 'costByCategory')), priced.costByCategory);
    assert.deepEqual(
      ['requests', 'cacheReadTokens', 'cacheCreationTokens', 'thinkingTokens', 'estimated'].map((c) => col(newest, c as never)),
      ['1', '5000', '300', '70', 'true'],
    );
    const creditsOnly = data[1]!;
    assert.deepEqual(['promptTokens', 'completionTokens', 'repo', 'branch', 'attribution', 'language'].map((c) => col(creditsOnly, c as never)), ['', '', '', '', '', '']);
    assert.equal(col(creditsOnly, 'requests'), '3');
    assert.equal(Number(col(creditsOnly, 'credits')), 3 * FROZEN.manifest.models['gpt-4.1']!, 'credits scale with the requests the row stands for');
    assert.equal(col(data[2]!, 'language'), 'typescript');
  });

  it('writes newline-delimited JSON with the same fields (costByCategory as JSON text), newest first', async () => {
    const file = path.join(dir, 'usage.json');
    assert.equal(await exportUsageData(file, 'json', await seeded(), FROZEN), 3);
    const out = (await fs.readFile(file, 'utf8')).split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(out.map((r) => r['id']), ['new, "quoted"', 'credits-only', 'old']);
    assert.deepEqual(Object.keys(out[0]!), [...EXPORT_COLUMNS]);
    assert.equal(typeof out[0]!['costByCategory'], 'string');
    assert.equal(out[1]!['costByCategory'], null);
    assert.equal(out[2]!['promptTokens'], 100);
    assert.equal(out[1]!['promptTokens'], null);
  });

  it('prices at export time: the same rows exported under other prices cost what those prices say', async () => {
    const store = await seeded();
    const a = path.join(dir, 'a.json');
    const b = path.join(dir, 'b.json');
    await exportUsageData(a, 'json', store, FROZEN);
    await exportUsageData(b, 'json', store, { ...FROZEN, pricePerCredit: 0.5, tokenPrices: undefined, version: 'x' });
    const cost = async (f: string): Promise<number> => {
      const line = (await fs.readFile(f, 'utf8')).split('\n').find((l) => l.includes('"id":"old"'))!;
      return (JSON.parse(line) as { cost: number }).cost;
    };
    assert.notEqual(await cost(a), await cost(b));
  });

  it('an empty store gives a header only (CSV) or an empty file (JSON), and a stream of rows is written chunk by chunk', async () => {
    const empty = new MemoryEventStore();
    const csv = path.join(dir, 'e.csv');
    const json = path.join(dir, 'e.json');
    assert.equal(await exportUsageData(csv, 'csv', empty, FROZEN), 0);
    assert.equal(await exportUsageData(json, 'json', empty, FROZEN), 0);
    assert.equal(await fs.readFile(csv, 'utf8'), csvHeader());
    assert.equal(await fs.readFile(json, 'utf8'), '');

    // The store hands over rows in chunks; each is written before the next is read.
    const seen: number[] = [];
    const chunked = {
      async *exportRows(): AsyncGenerator<RawEvent[]> {
        for (const part of [rows.slice(0, 2), rows.slice(2)]) {
          seen.push(Number((await fs.readFile(json, 'utf8')).split('\n').filter(Boolean).length));
          yield part;
        }
      },
    };
    assert.equal(await exportUsageData(json, 'json', chunked, FROZEN), 3);
    assert.deepEqual(seen, [0, 2], 'two rows were on disk when the second chunk was requested');
  });

  it('fails cleanly (and closes the file) when the store fails mid-stream', async () => {
    const broken = {
      async *exportRows(): AsyncGenerator<RawEvent[]> {
        yield rows.slice(0, 1);
        throw new Error('disk gone');
      },
    };
    await assert.rejects(exportUsageData(path.join(dir, 'x.csv'), 'csv', broken, FROZEN), /disk gone/);
  });

  it('csvCell quotes only what needs it', () => {
    assert.equal(csvCell(null), '');
    assert.equal(csvCell(0), '0');
    assert.equal(csvCell(false), 'false');
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('two\nlines'), '"two\nlines"');
  });

  it('renderRows renders one line per row in either format', () => {
    const price = createPricer(FROZEN);
    assert.equal(renderRows(rows, 'csv', price).split('\n').length, 4);
    assert.equal(renderRows([], 'json', price), '');
  });
});
