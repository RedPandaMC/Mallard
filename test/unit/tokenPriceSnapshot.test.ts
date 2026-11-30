import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import type { TokenPrices } from '../../src/extension-backend/domain/pricing';
import {
  DEFAULT_MIN_MODELS,
  LITELLM_PRICES_URL,
  OPENROUTER_MODELS_URL,
  canonicalPrices,
  checkGuards,
  isValidTokenPrice,
  parseLiteLlmPrices,
  parseOpenRouterModels,
  parseTokenPriceSnapshot,
  refreshTokenPriceSnapshot,
  serializeSnapshot,
} from '../../src/extension-backend/pricing/tokenPriceSnapshot';
import type { TokenPriceSnapshot } from '../../src/extension-backend/pricing/tokenPriceSnapshot';

/** `n` distinct models with a plausible price. */
function sheet(n: number, scale = 1): TokenPrices {
  const out: TokenPrices = {};
  for (let i = 0; i < n; i++) out[`gpt-${String(i).padStart(3, '0')}`] = { input: 0.000001 * scale, output: 0.000004 * scale };
  return out;
}

/** An OpenRouter payload with `n` models. */
function openRouterPayload(n: number, price = '0.000001'): unknown {
  return {
    data: Array.from({ length: n }, (_, i) => ({ id: `openai/gpt-${i}`, pricing: { prompt: price, completion: '0.000004' } })),
  };
}

/** A LiteLLM payload with `n` models. */
function liteLlmPayload(n: number): unknown {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`gpt-${i}`, { input_cost_per_token: 0.000001, output_cost_per_token: 0.000004 }]),
  );
}

describe('token price parsers', () => {
  it('parses OpenRouter: strips the provider, keeps tracked families, reads optional cache and reasoning prices', () => {
    const parsed = parseOpenRouterModels({
      data: [
        {
          id: 'Anthropic/Claude-Sonnet-4.5',
          pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '3e-7', input_cache_write: '0.00000375', internal_reasoning: '0.000015' },
        },
        { id: 'openai/gpt-4.1', pricing: { prompt: 0.000002, completion: 0.000008 } },
        { id: 'acme/unrelated', pricing: { prompt: '1', completion: '1' } },
        { id: 'openai/free-gpt', pricing: { prompt: '0', completion: '0' } },
        { id: 'openai/gpt-no-pricing' },
        { id: 7, pricing: {} },
      ],
    });
    assert.deepEqual(parsed, {
      'claude-sonnet-4.5': { input: 0.000003, output: 0.000015, cacheRead: 3e-7, cacheWrite: 0.00000375, thinking: 0.000015 },
      'gpt-4.1': { input: 0.000002, output: 0.000008 },
    });
    assert.deepEqual(parseOpenRouterModels(null), {});
    assert.deepEqual(parseOpenRouterModels({ data: 'x' }), {});
  });

  it('parses LiteLLM: first alias wins, zero and non-numeric prices are dropped', () => {
    const parsed = parseLiteLlmPrices({
      'gpt-4o': { input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001, cache_read_input_token_cost: 0.00000125 },
      'azure/gpt-4o': { input_cost_per_token: 9, output_cost_per_token: 9 },
      'claude-3-haiku': { input_cost_per_token: 0.00000025, output_cost_per_token: 0.00000125, cache_creation_input_token_cost: 3e-7, output_cost_per_reasoning_token: 0.00000125 },
      'gpt-free': { input_cost_per_token: 0, output_cost_per_token: 0 },
      'gpt-bad': { input_cost_per_token: 'x', output_cost_per_token: 1 },
      other: { input_cost_per_token: 1, output_cost_per_token: 1 },
    });
    assert.deepEqual(parsed, {
      'gpt-4o': { input: 0.0000025, output: 0.00001, cacheRead: 0.00000125 },
      'claude-3-haiku': { input: 0.00000025, output: 0.00000125, cacheWrite: 3e-7, thinking: 0.00000125 },
    });
    assert.deepEqual(parseLiteLlmPrices(undefined), {});
  });

  it('accepts a price only with a finite positive input and output', () => {
    assert.equal(isValidTokenPrice({ input: 1, output: 2 }), true);
    for (const bad of [null, 'x', {}, { input: 1 }, { input: 0, output: 1 }, { input: -1, output: 1 }, { input: NaN, output: 1 }, { input: 1, output: Infinity }, { input: '1', output: 1 }]) {
      assert.equal(isValidTokenPrice(bad), false, JSON.stringify(bad));
    }
  });
});

describe('token price snapshot file', () => {
  it('orders ids and fields deterministically and ends with a newline', () => {
    const snapshot: TokenPriceSnapshot = {
      generatedAt: '2026-01-01T00:00:00.000Z',
      source: 'openrouter',
      prices: { zeta: { output: 2, input: 1, thinking: 5, cacheWrite: 4, cacheRead: 3 }, alpha: { output: 2, input: 1 } },
    };
    const text = serializeSnapshot(snapshot);
    assert.ok(text.endsWith('}\n'));
    assert.deepEqual(Object.keys(JSON.parse(text)), ['generatedAt', 'source', 'prices']);
    assert.deepEqual(Object.keys(JSON.parse(text).prices), ['alpha', 'zeta']);
    assert.deepEqual(Object.keys(JSON.parse(text).prices.zeta), ['input', 'output', 'cacheRead', 'cacheWrite', 'thinking']);
    assert.equal(serializeSnapshot({ ...snapshot, prices: canonicalPrices({ alpha: snapshot.prices.alpha!, zeta: snapshot.prices.zeta! }) }), text);
  });

  it('reads a snapshot back, dropping unusable entries, and rejects what is not a snapshot', () => {
    const parsed = parseTokenPriceSnapshot({
      generatedAt: 't',
      source: 'litellm',
      prices: { good: { input: 1, output: 2 }, bad: { input: 0, output: 2 }, worse: 'x' },
    });
    assert.deepEqual(parsed, { generatedAt: 't', source: 'litellm', prices: { good: { input: 1, output: 2 } } });
    for (const raw of [
      null,
      'x',
      {},
      { generatedAt: 't', source: 's' },
      { generatedAt: 5, source: 's', prices: { a: { input: 1, output: 1 } } },
      { generatedAt: 't', source: 5, prices: { a: { input: 1, output: 1 } } },
      { generatedAt: 't', source: 's', prices: [] },
      { generatedAt: 't', source: 's', prices: {} },
      { generatedAt: 't', source: 's', prices: { a: { input: 0, output: 1 } } },
    ]) {
      assert.equal(parseTokenPriceSnapshot(raw), null, JSON.stringify(raw));
    }
  });

  it('the committed media/token-prices.json is a valid, canonical, large-enough snapshot', () => {
    const file = path.resolve(__dirname, '../../media/token-prices.json');
    const text = readFileSync(file, 'utf8');
    const snapshot = parseTokenPriceSnapshot(JSON.parse(text));
    assert.ok(snapshot, 'parses as a snapshot');
    assert.ok(Object.keys(snapshot.prices).length >= DEFAULT_MIN_MODELS, 'enough models');
    assert.deepEqual(checkGuards(snapshot.prices, undefined), []);
    assert.equal(serializeSnapshot(snapshot), text, 'exactly what the refresh script writes (sorted, no hand edits)');
    assert.ok(Number.isFinite(Date.parse(snapshot.generatedAt)));
  });
});

describe('checkGuards', () => {
  it('passes a healthy sheet, with or without a previous one', () => {
    assert.deepEqual(checkGuards(sheet(25), undefined), []);
    assert.deepEqual(checkGuards(sheet(25, 3), sheet(25)), [], 'a 3x move is fine');
  });

  it('refuses too few models, by default 20 and by option', () => {
    assert.match(checkGuards(sheet(19), undefined)[0]!, /only 19 models parsed \(need at least 20\)/);
    assert.deepEqual(checkGuards(sheet(19), undefined, { minModels: 5 }), []);
    assert.match(checkGuards(sheet(4), undefined, { minModels: 5 })[0]!, /need at least 5/);
  });

  it('refuses a price that is not finite and positive, required or optional', () => {
    const bad = sheet(20) as Record<string, unknown>;
    bad['gpt-000'] = { input: NaN, output: 1 };
    bad['gpt-001'] = { input: 1, output: -1 };
    bad['gpt-002'] = { input: 1, output: 1, cacheRead: -5 };
    bad['gpt-003'] = { input: 1, output: 1, thinking: Infinity };
    bad['gpt-004'] = { input: 1, output: 1, cacheWrite: 2 };
    const problems = checkGuards(bad as TokenPrices, undefined);
    assert.equal(problems.length, 4);
    assert.match(problems[0]!, /gpt-000\.input is not a finite positive number \(NaN\)/);
    assert.match(problems[1]!, /gpt-001\.output/);
    assert.match(problems[2]!, /gpt-002\.cacheRead/);
    assert.match(problems[3]!, /gpt-003\.thinking/);
  });

  it('refuses a more than 10x move in either direction, unless forced', () => {
    const previous = sheet(25);
    const up = checkGuards(sheet(25, 11), previous);
    assert.equal(up.length, 1);
    assert.match(up[0]!, /50 price\(s\) changed by more than 10x \(gpt-000\.input 0\.000001 -> 0\.000011, .*, \.\.\.\); rerun with --force/);
    assert.equal(checkGuards(sheet(25, 1 / 11), previous).length, 1, 'a drop counts too');
    assert.deepEqual(checkGuards(sheet(25, 10), previous), [], 'exactly 10x is allowed');
    assert.deepEqual(checkGuards(sheet(25, 11), previous, { force: true }), []);
    assert.match(checkGuards(sheet(25, 11), previous, { force: true, minModels: 99 })[0]!, /only 25 models/, 'force does not lift the model count');
  });

  it('compares only the models and fields both sheets have', () => {
    const previous: TokenPrices = { ...sheet(20), 'gpt-000': { input: 0.000001, output: 0.000004, cacheRead: 1e-7 }, 'gone-gpt': { input: 1, output: 1 } };
    const next: TokenPrices = { ...sheet(20), 'brand-new-gpt': { input: 99, output: 99 } };
    assert.deepEqual(checkGuards(next, previous), [], 'a new model, a dropped model and a dropped field are not moves');
    const moved: TokenPrices = { ...next, 'gpt-000': { input: 0.000001, output: 0.000004, cacheRead: 5 } };
    assert.match(checkGuards(moved, previous)[0]!, /gpt-000\.cacheRead 1e-7 -> 5/);
  });
});

describe('refreshTokenPriceSnapshot', () => {
  const NOW = new Date('2026-06-01T12:00:00.000Z');
  const fetcher = (routes: Record<string, unknown>) => async (url: string): Promise<unknown> => {
    const hit = routes[url];
    if (hit instanceof Error) throw hit;
    if (hit === undefined) throw new Error(`HTTP 404 for ${url}`);
    return hit;
  };

  it('writes a fresh snapshot from OpenRouter when there is none yet', async () => {
    const log: string[] = [];
    const result = await refreshTokenPriceSnapshot({ fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: openRouterPayload(25) }), now: () => NOW, log: (l) => log.push(l) });
    assert.equal(result.changed, true);
    assert.equal(result.snapshot.source, 'openrouter');
    assert.equal(result.snapshot.generatedAt, NOW.toISOString());
    assert.equal(Object.keys(result.snapshot.prices).length, 25);
    assert.deepEqual(log, ['openrouter: 25 models']);
  });

  it('defaults to the real clock', async () => {
    const before = Date.now();
    const result = await refreshTokenPriceSnapshot({ fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: openRouterPayload(25) }) });
    assert.ok(Date.parse(result.snapshot.generatedAt) >= before);
  });

  it('falls back to LiteLLM when OpenRouter fails or yields too few models', async () => {
    const down = await refreshTokenPriceSnapshot({
      fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: new Error('Timeout'), [LITELLM_PRICES_URL]: liteLlmPayload(30) }),
      now: () => NOW,
    });
    assert.equal(down.snapshot.source, 'litellm');
    assert.equal(Object.keys(down.snapshot.prices).length, 30);

    const log: string[] = [];
    const thin = await refreshTokenPriceSnapshot({
      fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: openRouterPayload(3), [LITELLM_PRICES_URL]: liteLlmPayload(30) }),
      now: () => NOW,
      log: (l) => log.push(l),
    });
    assert.equal(thin.snapshot.source, 'litellm');
    assert.deepEqual(log, ['openrouter skipped: openrouter: only 3 models parsed (need at least 20)', 'litellm: 30 models']);
  });

  it('throws naming every source when none gives a usable sheet', async () => {
    await assert.rejects(
      refreshTokenPriceSnapshot({ fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: new Error('Timeout'), [LITELLM_PRICES_URL]: liteLlmPayload(2) }) }),
      /no price source gave a usable sheet \(openrouter: Timeout; litellm: only 2 models parsed \(need at least 20\)\)/,
    );
    await assert.rejects(refreshTokenPriceSnapshot({ fetchJson: async () => Promise.reject('plain string') }), /openrouter: plain string/);
  });

  it('keeps the previous snapshot byte for byte when the prices did not change', async () => {
    const first = await refreshTokenPriceSnapshot({ fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: openRouterPayload(25) }), now: () => NOW });
    const later = await refreshTokenPriceSnapshot({
      fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: openRouterPayload(25) }),
      previous: first.snapshot,
      now: () => new Date('2026-07-01T00:00:00.000Z'),
    });
    assert.equal(later.changed, false);
    assert.equal(later.snapshot, first.snapshot);
    assert.equal(later.snapshot.generatedAt, NOW.toISOString(), 'no timestamp churn');
  });

  it('keeps the previous snapshot even when only the source differs (an OpenRouter outage that LiteLLM covers)', async () => {
    const previous: TokenPriceSnapshot = { generatedAt: 'then', source: 'openrouter', prices: canonicalPrices(parseOpenRouterModels(openRouterPayload(25))) };
    const result = await refreshTokenPriceSnapshot({
      fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: new Error('HTTP 503'), [LITELLM_PRICES_URL]: liteLlmPayload(25) }),
      previous,
    });
    assert.equal(result.changed, false);
    assert.equal(result.snapshot, previous);
  });

  it('stamps a new generatedAt when a price changed', async () => {
    const previous: TokenPriceSnapshot = { generatedAt: 'then', source: 'openrouter', prices: canonicalPrices(parseOpenRouterModels(openRouterPayload(25))) };
    const result = await refreshTokenPriceSnapshot({ fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: openRouterPayload(25, '0.000002') }), previous, now: () => NOW });
    assert.equal(result.changed, true);
    assert.equal(result.snapshot.generatedAt, NOW.toISOString());
    assert.equal(result.snapshot.prices['gpt-0']!.input, 0.000002);
  });

  it('refuses a feed that moved a price more than 10x, unless forced; it does not fall back to LiteLLM', async () => {
    const previous: TokenPriceSnapshot = { generatedAt: 'then', source: 'openrouter', prices: canonicalPrices(parseOpenRouterModels(openRouterPayload(25))) };
    const routes = { [OPENROUTER_MODELS_URL]: openRouterPayload(25, '0.0001'), [LITELLM_PRICES_URL]: liteLlmPayload(25) };
    await assert.rejects(refreshTokenPriceSnapshot({ fetchJson: fetcher(routes), previous }), /openrouter prices refused: 25 price\(s\) changed by more than 10x/);
    const forced = await refreshTokenPriceSnapshot({ fetchJson: fetcher(routes), previous, force: true, now: () => NOW });
    assert.equal(forced.changed, true);
    assert.equal(forced.snapshot.prices['gpt-0']!.input, 0.0001);
  });

  it('honours a lower model minimum', async () => {
    const result = await refreshTokenPriceSnapshot({ fetchJson: fetcher({ [OPENROUTER_MODELS_URL]: openRouterPayload(3) }), minModels: 3, now: () => NOW });
    assert.equal(Object.keys(result.snapshot.prices).length, 3);
  });
});
