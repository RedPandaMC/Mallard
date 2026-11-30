import { strict as assert } from 'assert';
import type { PricingSnapshot } from '../../src/extension-backend/domain/contracts';
import { priceUsage } from '../../src/extension-backend/domain/pricing';
import {
  buildStreamBatch,
  chunkEvents,
  STREAM_BATCH_MAX_EVENTS,
  toStreamEvent,
} from '../../src/extension-backend/export/payload';
import { FROZEN } from '../golden/frozen';
import { withFrozenDateSync, withTzSync } from '../golden/support/time';
import { makeRaw } from './helpers';

describe('toStreamEvent', () => {
  it('maps a stored, labeled row to the wire shape, priced with the pricing it is given', () => {
    const e = makeRaw({
      id: 'ev-1', ts: 1_700_000_000_000, modelId: 'gpt-4o', surface: 'chat',
      source: 'local', promptTokens: 100, completionTokens: 40, language: 'typescript',
    });
    const priced = priceUsage(e, FROZEN);
    assert.deepEqual(toStreamEvent(e, FROZEN), {
      id: 'ev-1', ts: 1_700_000_000_000, connector: 'local', model: 'gpt-4o',
      surface: 'chat', credits: priced.credits, cost_usd: priced.cost, estimated: true,
      prompt_tokens: 100, completion_tokens: 40,
      cost_by_category: priced.costByCategory,
      language: 'typescript',
    });
    assert.ok(priced.cost > 0 && priced.costByCategory?.input !== undefined);
  });

  it('prices at send time: the same row costs what the CURRENT prices say', () => {
    const e = makeRaw({ ts: 1, modelId: 'gpt-4o', source: 'claude-code', promptTokens: 1_000_000, completionTokens: 0 });
    const dearer: PricingSnapshot = {
      ...FROZEN,
      tokenPrices: { 'gpt-4o': { input: 10e-6, output: 1e-6 } },
      manifest: { ...FROZEN.manifest, models: { ...FROZEN.manifest.models, 'gpt-4o': 7 } },
      version: 'other',
    };
    const before = toStreamEvent(e, FROZEN);
    const after = toStreamEvent(e, dearer);
    assert.equal(after.credits, 7);
    assert.ok(Math.abs(after.cost_usd - 10) < 1e-9);
    assert.notEqual(before.cost_usd, after.cost_usd);
  });

  it('exports edge-calculated repo, branch, and attribution when present', () => {
    const e = makeRaw({ ts: 1, repo: 'org/app', branch: 'feature/x', attribution: 'heuristic' });
    const wire = toStreamEvent(e, FROZEN) as unknown as Record<string, unknown>;
    assert.equal(wire['repo'], 'org/app');
    assert.equal(wire['branch'], 'feature/x');
    assert.equal(wire['attribution'], 'heuristic');
  });

  it('omits optional fields that are absent instead of sending zeros', () => {
    const wire = toStreamEvent(makeRaw({ ts: 1 }), FROZEN) as unknown as Record<string, unknown>;
    for (const k of ['prompt_tokens', 'completion_tokens', 'cache_creation_tokens',
                     'cache_read_tokens', 'thinking_tokens', 'cost_by_category', 'language',
                     'repo', 'branch', 'attribution']) {
      assert.equal(k in wire, false, k);
    }
  });

  it('sends a known 0 prompt/completion count, but not a cache/thinking count of 0', () => {
    const wire = toStreamEvent(makeRaw({ ts: 1, promptTokens: 0, completionTokens: 0 }), FROZEN) as unknown as Record<string, unknown>;
    assert.equal(wire['prompt_tokens'], 0);
    assert.equal(wire['completion_tokens'], 0);
    assert.equal('cache_read_tokens' in wire, false);
  });
});

describe('toStreamEvent — full token breakdown', () => {
  it('maps cache and thinking token counts when present, each on its own', () => {
    const wire = toStreamEvent(makeRaw({
      ts: 1, source: 'claude-code', cacheCreationTokens: 7, cacheReadTokens: 9, thinkingTokens: 3,
    }), FROZEN) as unknown as Record<string, unknown>;
    assert.equal(wire['cache_creation_tokens'], 7);
    assert.equal(wire['cache_read_tokens'], 9);
    assert.equal(wire['thinking_tokens'], 3);
    const onlyRead = toStreamEvent(makeRaw({ ts: 1, source: 'claude-code', cacheReadTokens: 9 }), FROZEN) as unknown as Record<string, unknown>;
    assert.equal(onlyRead['cache_read_tokens'], 9);
    assert.equal('cache_creation_tokens' in onlyRead, false);
  });
});

describe('buildStreamBatch', () => {
  it('wraps events in a v1 envelope with instance hash and send time', () => {
    const before = Date.now();
    const batch = buildStreamBatch([makeRaw({ ts: 1 }), makeRaw({ ts: 2 })], FROZEN);
    assert.equal(batch.schema_version, 1);
    assert.match(batch.instance_id, /^[0-9a-f]{64}$/);
    assert.ok(batch.sent_at >= before);
    assert.equal(batch.tz_offset_minutes, -new Date(batch.sent_at).getTimezoneOffset());
    assert.equal(batch.events.length, 2);
  });

  it('takes the UTC offset in force at sent_at, not at some other reading of the clock', () => {
    // The US springs forward at 10:00 UTC on 2026-03-08: an hour later the offset is -7h, an hour earlier -8h.
    const sentAt = Date.UTC(2026, 2, 8, 11, 0);
    const batch = withTzSync('America/Los_Angeles', () => withFrozenDateSync(sentAt, () => buildStreamBatch([], FROZEN)));
    assert.equal(batch.sent_at, sentAt);
    assert.equal(batch.tz_offset_minutes, -7 * 60);
    const before = withTzSync('America/Los_Angeles', () => withFrozenDateSync(Date.UTC(2026, 2, 8, 9, 0), () => buildStreamBatch([], FROZEN)));
    assert.equal(before.tz_offset_minutes, -8 * 60);
  });
});

describe('chunkEvents', () => {
  it('splits into wire-sized chunks, oldest first', () => {
    const events = Array.from({ length: STREAM_BATCH_MAX_EVENTS + 5 }, (_, i) =>
      makeRaw({ id: `e${i}`, ts: 1000 - i }));
    const chunks = chunkEvents(events);
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]!.length, STREAM_BATCH_MAX_EVENTS);
    assert.equal(chunks[1]!.length, 5);
    // Oldest first across the whole sequence.
    const flat = chunks.flat();
    for (let i = 1; i < flat.length; i++) assert.ok(flat[i]!.ts >= flat[i - 1]!.ts);
  });

  it('returns no chunks for no events', () => {
    assert.deepEqual(chunkEvents([]), []);
  });

  it('honours an explicit chunk size', () => {
    const events = [makeRaw({ id: 'a', ts: 2 }), makeRaw({ id: 'b', ts: 1 }), makeRaw({ id: 'c', ts: 3 })];
    const chunks = chunkEvents(events, 2);
    assert.equal(chunks.length, 2);
    assert.deepEqual(chunks[0]!.map((e) => e.id), ['b', 'a']);
    assert.deepEqual(chunks[1]!.map((e) => e.id), ['c']);
  });
});
