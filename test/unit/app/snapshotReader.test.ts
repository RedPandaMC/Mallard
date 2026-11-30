import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filterKey, SnapshotReader } from '../../../src/extension-backend/app/SnapshotReader';
import type { PricingSnapshot } from '../../../src/extension-backend/domain/contracts';
import { MemoryEventStore } from '../../../src/extension-backend/store/MemoryEventStore';
import { SqliteEventStore } from '../../../src/extension-backend/store/sqlite/SqliteEventStore';
import { FROZEN } from '../../golden/frozen';
import { makeRaw } from '../helpers';

const at = (y: number, mo: number, d: number, h = 12): number => new Date(y, mo - 1, d, h).getTime();

describe('SnapshotReader — the dashboard read on the store, priced at read time', () => {
  let store: SqliteEventStore;
  let dir: string;
  let pricing: PricingSnapshot;
  const reader = (): SnapshotReader => new SnapshotReader(store, { snapshot: () => pricing });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-snapreader-'));
    store = await SqliteEventStore.open(dir);
    pricing = FROZEN;
  });
  afterEach(async () => {
    await store.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('an empty store reads as all zeros, with nothing to filter by', async () => {
    const data = await reader().read({}, at(2026, 6, 10));
    assert.equal(data.totals.all.eventCount, 0);
    assert.deepEqual(data.daily, []);
    assert.deepEqual(data.dims, { models: [], surfaces: [], sources: [], repos: [] });
    const filtered = await reader().read({ models: ['x'], range: { start: 0, end: 1e13 } }, at(2026, 6, 10));
    assert.equal(filtered.totals.all.eventCount, 0);
  });

  it('prices what is stored with the current prices: totals, hourly, categories, today and month to date', async () => {
    await store.insert([
      makeRaw({ id: 'a', ts: at(2026, 6, 10, 9), modelId: 'gpt-4o', promptTokens: 1000, completionTokens: 500, repo: 'alpha' }),
      makeRaw({ id: 'b', ts: at(2026, 6, 9, 15), source: 'claude-code', modelId: 'claude-sonnet-4-5-20250929', promptTokens: 1_000_000, completionTokens: 0 }),
      makeRaw({ id: 'c', ts: at(2026, 5, 31, 9), modelId: 'gpt-4.1' }),
    ]);
    const data = await reader().read({}, at(2026, 6, 10, 10));
    assert.equal(data.totals.all.eventCount, 3);
    assert.equal(data.totals.today.eventCount, 1);
    assert.equal(data.totals.mtd.eventCount, 2, 'May 31 is not in June');
    assert.deepEqual(data.hourly.map((h) => h.hourLocal).sort((x, y) => x - y), [9, 15]);
    assert.ok(data.categories.some((c) => c.category === 'input'));
    assert.ok(Math.abs(data.totals.all.cost - (0.00325 + 3)) < 0.1, 'the Claude row costs $3 of input at the bundled list price');
    // The same rows, a pricier feed: the answer changes without a write.
    pricing = { ...FROZEN, tokenPrices: { ...FROZEN.tokenPrices, 'claude-sonnet-4.5': { input: 6e-6, output: 30e-6 } }, version: 'dearer' };
    const dearer = await reader().read({}, at(2026, 6, 10, 10));
    assert.ok(dearer.totals.all.cost > data.totals.all.cost + 2);
  });

  it('reads ALL of history for an empty filter, however early `now` is, and clips a filter range to what is stored', async () => {
    await store.insert([makeRaw({ id: 'old', ts: at(2023, 1, 5) }), makeRaw({ id: 'new', ts: at(2026, 6, 10) })]);
    const early = await reader().read({}, at(2022, 1, 1));
    assert.equal(early.totals.all.eventCount, 2, 'a clock before the data does not hide it');
    const wide = await reader().read({ range: { start: 0, end: Number.MAX_SAFE_INTEGER } }, at(2026, 6, 10));
    assert.equal(wide.totals.all.eventCount, 2, 'an enormous range is clipped to the data, not read window by window from 1970');
    const narrow = await reader().read({ range: { start: at(2026, 6, 1), end: at(2026, 7, 1) } }, at(2026, 6, 10));
    assert.equal(narrow.totals.all.eventCount, 1);
    const outside = await reader().read({ range: { start: at(2020, 1, 1), end: at(2021, 1, 1) } }, at(2026, 6, 10));
    assert.equal(outside.totals.all.eventCount, 0);
  });

  it('`dims` ignore every filter but the range, so the dropdowns keep their choices', async () => {
    await store.insert([
      makeRaw({ id: 'a', ts: at(2026, 6, 10), modelId: 'gpt-4o', repo: 'alpha' }),
      makeRaw({ id: 'b', ts: at(2026, 6, 10), modelId: 'o3-mini', repo: 'beta', surface: 'agent' }),
      makeRaw({ id: 'c', ts: at(2025, 1, 10), modelId: 'old-model' }),
    ]);
    const range = { start: at(2026, 6, 1), end: at(2026, 7, 1) };
    const data = await reader().read({ models: ['gpt-4o'], range }, at(2026, 6, 10));
    assert.equal(data.totals.all.eventCount, 1);
    assert.deepEqual(data.dims.models, ['gpt-4o', 'o3-mini'], 'o3-mini is hidden by the filter but still offered; old-model is outside the range');
    assert.deepEqual(data.dims.repos, ['alpha', 'beta']);
    const branchFilter = await reader().read({ branches: ['main'] }, at(2026, 6, 10));
    assert.equal(branchFilter.totals.all.eventCount, 0);
    assert.deepEqual(branchFilter.dims.models, ['gpt-4o', 'o3-mini', 'old-model'], 'without a range filter the dims cover everything');
  });

  it('repos can be filtered by the "unattributed" sentinel, and sources and surfaces too', async () => {
    await store.insert([
      makeRaw({ id: 'a', ts: at(2026, 6, 10), repo: 'alpha' }),
      makeRaw({ id: 'b', ts: at(2026, 6, 10), repo: null, source: 'claude-code', surface: 'agent' }),
    ]);
    const unattributed = await reader().read({ repos: ['unattributed'] }, at(2026, 6, 10));
    assert.equal(unattributed.totals.all.eventCount, 1);
    assert.equal((await reader().read({ sources: ['claude-code'], surfaces: ['agent'] }, at(2026, 6, 10))).totals.all.eventCount, 1);
  });

  describe('the memo', () => {
    it('serves the same result until the data, the local day, the prices or the filter change', async () => {
      await store.insert([makeRaw({ id: 'a', ts: at(2026, 6, 10, 9) })]);
      const r = reader();
      const first = await r.read({}, at(2026, 6, 10, 10));
      assert.strictEqual(await r.read({}, at(2026, 6, 10, 23)), first, 'same version, day, prices, filter');

      assert.notStrictEqual(await r.read({ models: ['gpt-4o'] }, at(2026, 6, 10, 10)), first, 'another filter');
      assert.notStrictEqual(await r.read({}, at(2026, 6, 10, 10)), first, 'the single memo slot now holds the filtered read');

      const second = await r.read({}, at(2026, 6, 10, 10));
      await store.insert([makeRaw({ id: 'b', ts: at(2026, 6, 10, 9) })]);
      const third = await r.read({}, at(2026, 6, 10, 10));
      assert.notStrictEqual(third, second, 'a write');
      assert.equal(third.totals.all.eventCount, 2);

      pricing = { ...FROZEN, version: 'new-prices' };
      assert.notStrictEqual(await r.read({}, at(2026, 6, 10, 10)), third, 'a price change');
    });

    it('recomputes when the local day changes without any write (today and month to date are clock-dependent)', async () => {
      await store.insert([makeRaw({ id: 'a', ts: at(2026, 6, 10, 12) }), makeRaw({ id: 'b', ts: at(2026, 6, 11, 12) })]);
      const r = reader();
      assert.equal((await r.read({}, at(2026, 6, 10, 13))).totals.today.eventCount, 1);
      const nextDay = await r.read({}, at(2026, 6, 11, 13));
      assert.equal(nextDay.totals.today.eventCount, 1);
      assert.equal(nextDay.totals.today.credits, (await r.read({}, at(2026, 6, 11, 14))).totals.today.credits);
      await store.insert([makeRaw({ id: 'c', ts: at(2026, 7, 1, 12) })]);
      assert.equal((await r.read({}, at(2026, 7, 1, 13))).totals.mtd.eventCount, 1, 'a new month starts its own count');
    });

    it('does not cache a result under a version bumped while the read was in flight', async () => {
      await store.insert([makeRaw({ id: 'a', ts: at(2026, 6, 10, 9) })]);
      let raced = false;
      const racy = new SnapshotReader(
        {
          dataVersion: () => store.dataVersion(),
          timeBounds: () => store.timeBounds(),
          requestsByModelForBranch: (b) => store.requestsByModelForBranch(b),
          aggregateRange: async (f, range) => {
            const groups = await store.aggregateRange(f, range);
            if (!raced) {
              raced = true;
              await store.insert([makeRaw({ id: 'late', ts: at(2026, 6, 10, 9) + 1 })]); // commits after the query ran
            }
            return groups;
          },
        },
        { snapshot: () => pricing },
      );
      const first = await racy.read({}, at(2026, 6, 10, 10));
      assert.equal(first.totals.all.eventCount, 1, 'the in-flight read predates the write');
      const second = await racy.read({}, at(2026, 6, 10, 10));
      assert.equal(second.totals.all.eventCount, 2, 'the stale result must not be cached as current');
    });

    it('sees a row another window wrote (PRAGMA data_version), and keeps no memo of its own for it', async () => {
      const other = await SqliteEventStore.open(dir);
      try {
        await store.insert([makeRaw({ id: 'a', ts: at(2026, 6, 10, 9) })]);
        const r = reader();
        assert.equal((await r.read({}, at(2026, 6, 10, 10))).totals.all.eventCount, 1);
        await other.insert([makeRaw({ id: 'from-other-window', ts: at(2026, 6, 10, 9) })]);
        assert.equal((await r.read({}, at(2026, 6, 10, 10))).totals.all.eventCount, 2);
      } finally {
        await other.close();
      }
    });

    it('filterKey ignores the order of the values, and tells ranges and clauses apart', () => {
      assert.equal(filterKey({ models: ['b', 'a'] }), filterKey({ models: ['a', 'b'] }));
      assert.notEqual(filterKey({ models: ['a'] }), filterKey({ surfaces: ['chat'] }));
      assert.notEqual(filterKey({ range: { start: 1, end: 2 } }), filterKey({ range: { start: 1, end: 3 } }));
      assert.notEqual(filterKey({}), filterKey({ range: { start: 0, end: 0 } }));
    });
  });

  describe('creditsByBranch', () => {
    it('is requests per model times the model\'s multiplier, summed; 0 for an unknown branch', async () => {
      await store.insert([
        makeRaw({ id: 'a', ts: at(2026, 6, 10), modelId: 'gpt-4o', branch: 'feature/x' }),
        makeRaw({ id: 'b', ts: at(2026, 6, 10), modelId: 'gpt-4o', branch: 'feature/x' }),
        makeRaw({ id: 'c', ts: at(2026, 6, 10), modelId: 'claude-sonnet-4-5-20250929', source: 'claude-code', branch: 'feature/x' }),
        makeRaw({ id: 'd', ts: at(2026, 6, 10), modelId: 'gpt-4o', branch: 'main' }),
      ]);
      const r = reader();
      const gpt = FROZEN.manifest.models['gpt-4o']!;
      const sonnet = FROZEN.manifest.models['claude-sonnet-4-5']!;
      assert.ok(Math.abs((await r.creditsByBranch('feature/x')) - (2 * gpt + sonnet)) < 1e-12);
      assert.equal(await r.creditsByBranch('no-such-branch'), 0);
      pricing = { ...FROZEN, manifest: { ...FROZEN.manifest, models: { ...FROZEN.manifest.models, 'gpt-4o': 10 } }, version: 'm2' };
      assert.ok(Math.abs((await r.creditsByBranch('feature/x')) - (20 + sonnet)) < 1e-12, 'repriced by the current multipliers');
    });

    it('counts the requests a rolled-up row stands for', async () => {
      const memory = new MemoryEventStore({ now: () => at(2026, 6, 10), retentionDays: 30 });
      await memory.insert([makeRaw({ id: 'x', ts: at(2026, 3, 1), modelId: 'gpt-4o', branch: 'main', requests: 4 })]);
      assert.equal(await new SnapshotReader(memory, { snapshot: () => FROZEN }).creditsByBranch('main'), 4 * FROZEN.manifest.models['gpt-4o']!);
    });
  });

  describe('recentCredits', () => {
    it('prices only requests from the last window, by their own timestamps, however late they were ingested', async () => {
      const now = Date.UTC(2026, 5, 10, 12, 7);
      await store.insert([
        makeRaw({ id: 'recent-1', ts: now - 10 * 60_000, modelId: 'gpt-4o' }),
        makeRaw({ id: 'recent-2', ts: now - 40 * 60_000, modelId: 'gpt-4o' }),
        makeRaw({ id: 'old', ts: now - 3 * 3_600_000, modelId: 'gpt-4o' }),
        makeRaw({ id: 'yesterday', ts: now - 26 * 3_600_000, modelId: 'gpt-4o' }),
      ]);
      const { credits, spanMs } = (await reader().recentCredits(3_600_000, now))!;
      assert.ok(Math.abs(credits - 2 * FROZEN.manifest.models['gpt-4o']!) < 1e-12, 'two requests fall in the window');
      assert.ok(spanMs >= 3_600_000 && spanMs < 3_600_000 + 15 * 60_000, `the span covers whole 15-minute buckets (${spanMs})`);
    });

    it('is 0 credits for a window with no requests, and for an empty store', async () => {
      assert.equal((await reader().recentCredits(3_600_000, Date.UTC(2026, 5, 10)))!.credits, 0);
    });
  });

  it('works over the in-memory fallback store as well', async () => {
    const memory = new MemoryEventStore();
    await memory.insert([makeRaw({ id: 'a', ts: at(2026, 6, 10, 9), modelId: 'gpt-4o' })]);
    const data = await new SnapshotReader(memory, { snapshot: () => FROZEN }).read({}, at(2026, 6, 10, 10));
    assert.equal(data.totals.all.eventCount, 1);
  });
});
