/**
 * The per-token price layers of PricingService, from the top:
 * live fetch > fresh cache > stale cache (up to 30 days) > the snapshot bundled
 * in the extension (media/token-prices.json) > the compiled-in list prices.
 * Whole sheets replace each other; `version` and `onDidChange` follow content.
 */
import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PricingService } from '../../src/extension-backend/pricing/PricingService';
import type { PricingManifest, TokenPrices } from '../../src/extension-backend/domain/pricing';

/* eslint-disable @typescript-eslint/no-require-imports */
const https = require('https') as typeof import('https');

const MANIFEST: PricingManifest = { version: 1, pricePerCredit: 0.04, updatedAt: '2026-01-01T00:00:00Z', models: { 'gpt-4o': 1 } };
const DAY = 24 * 60 * 60 * 1000;

const BUNDLED_PRICES: TokenPrices = {
  'claude-sonnet-4.5': { input: 3e-6, output: 15e-6 },
  'gpt-4.1': { input: 2e-6, output: 8e-6 },
};
const CACHED_PRICES: TokenPrices = { 'claude-sonnet-4.5': { input: 4e-6, output: 16e-6 } };
const LIVE_PRICES: TokenPrices = { 'claude-sonnet-4.5': { input: 5e-6, output: 17e-6 }, 'gpt-5': { input: 1e-6, output: 8e-6 } };

/** An OpenRouter payload that parses to the given prices. */
function openRouterOf(prices: TokenPrices): unknown {
  return {
    data: Object.entries(prices).map(([id, p]) => ({ id: `vendor/${id}`, pricing: { prompt: String(p.input), completion: String(p.output) } })),
  };
}

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'mallard-bundled-prices-'));
}

/** Answer https.get for the routes (url substring to JSON; anything else is a 404); returns the urls asked for. */
function stubNetwork(routes: Record<string, unknown>): { urls: string[]; restore(): void } {
  const urls: string[] = [];
  const orig = https.get;
  https.get = ((url: unknown, _opts: unknown, cb: (res: unknown) => void) => {
    const target = String(url);
    urls.push(target);
    const hit = Object.entries(routes).find(([k]) => target.includes(k));
    const req = { on() { return req; }, destroy() { return req; } };
    setImmediate(() => {
      const listeners: Record<string, (d?: Buffer) => void> = {};
      cb(
        hit
          ? { statusCode: 200, headers: {}, on: (ev: string, fn: (d?: Buffer) => void) => void (listeners[ev] = fn) }
          : { statusCode: 404, headers: {}, resume() {}, on: (ev: string, fn: (d?: Buffer) => void) => void (listeners[ev] = fn) },
      );
      setImmediate(() => {
        if (hit) listeners['data']?.(Buffer.from(JSON.stringify(hit[1])));
        listeners['end']?.();
      });
    });
    return req;
  }) as unknown as typeof https.get;
  return { urls, restore: () => void (https.get = orig) };
}

async function writeCache(dir: string, prices: TokenPrices, ageMs: number): Promise<void> {
  await fs.writeFile(path.join(dir, 'token-prices.json'), JSON.stringify({ fetchedAt: new Date(Date.now() - ageMs).toISOString(), prices }));
}

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe('PricingService — bundled token-price snapshot', () => {
  let dir: string;
  let net: ReturnType<typeof stubNetwork> | undefined;
  beforeEach(async () => {
    dir = await tmpDir();
  });
  afterEach(async () => {
    net?.restore();
    net = undefined;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('serves the bundled prices from construction, as its own copy', () => {
    const input = { ...BUNDLED_PRICES };
    const svc = new PricingService(dir, MANIFEST, '', input);
    assert.deepEqual(svc.tokenPrices, BUNDLED_PRICES);
    assert.deepEqual(svc.snapshot().tokenPrices, BUNDLED_PRICES);
    delete input['gpt-4.1'];
    assert.deepEqual(svc.tokenPrices, BUNDLED_PRICES, 'later edits of the caller object do not leak in');
    assert.equal(new PricingService(dir, MANIFEST).tokenPrices, undefined, 'no bundled sheet and nothing fetched: the compiled-in list prices apply');
    svc.dispose();
  });

  it('a bundled-only start has a stable version and announces nothing, offline or not', async () => {
    net = stubNetwork({}); // every feed 404s: offline in effect
    const a = new PricingService(dir, MANIFEST, '', BUNDLED_PRICES);
    const b = new PricingService(dir, MANIFEST, '', { 'gpt-4.1': BUNDLED_PRICES['gpt-4.1']!, 'claude-sonnet-4.5': BUNDLED_PRICES['claude-sonnet-4.5']! });
    assert.equal(a.version, b.version, 'key order does not matter');
    assert.notEqual(a.version, new PricingService(dir, MANIFEST).version, 'having a bundled sheet is part of the version');
    const before = a.version;
    const fired: string[] = [];
    a.onDidChange((v) => fired.push(v));
    await a.load();
    await settle();
    assert.equal(a.version, before);
    assert.deepEqual(fired, []);
    assert.deepEqual(a.tokenPrices, BUNDLED_PRICES, 'a failed refresh keeps the bundled sheet');
    a.dispose();
    b.dispose();
  });

  it('a fresh cache replaces the bundled sheet without a network call, and announces the change', async () => {
    await writeCache(dir, CACHED_PRICES, 60_000);
    net = stubNetwork({ 'openrouter.ai': openRouterOf(LIVE_PRICES) });
    const svc = new PricingService(dir, MANIFEST, '', BUNDLED_PRICES);
    const fired: string[] = [];
    svc.onDidChange((v) => fired.push(v));
    await svc.load();
    await settle();
    assert.deepEqual(svc.tokenPrices, CACHED_PRICES);
    assert.equal(net.urls.filter((u) => u.includes('openrouter') || u.includes('litellm')).length, 0, 'a fresh cache is not refreshed');
    assert.deepEqual(fired, [svc.version]);
    svc.dispose();
  });

  it('a stale cache (a day to 30 days old) beats the bundled sheet, and the live fetch beats the cache', async () => {
    await writeCache(dir, CACHED_PRICES, 20 * DAY);
    net = stubNetwork({}); // refresh fails: the stale cache stays on top of the bundled sheet
    const offline = new PricingService(dir, MANIFEST, '', BUNDLED_PRICES);
    await offline.load();
    await settle();
    assert.deepEqual(offline.tokenPrices, CACHED_PRICES);
    offline.dispose();
    net.restore();

    net = stubNetwork({ 'openrouter.ai': openRouterOf(LIVE_PRICES) });
    const online = new PricingService(dir, MANIFEST, '', BUNDLED_PRICES);
    const fired: string[] = [];
    online.onDidChange((v) => fired.push(v));
    await online.load();
    await settle();
    assert.deepEqual(online.tokenPrices, LIVE_PRICES, 'the whole live sheet replaced the cache, not merged with it');
    assert.equal(fired.length, 2, 'once for the stale cache, once for the live sheet');
    assert.equal(fired[1], online.version);
    online.dispose();
  });

  it('a cache older than 30 days is ignored: the bundled sheet is the baseline', async () => {
    await writeCache(dir, CACHED_PRICES, 31 * DAY);
    net = stubNetwork({});
    const svc = new PricingService(dir, MANIFEST, '', BUNDLED_PRICES);
    await svc.load();
    await settle();
    assert.deepEqual(svc.tokenPrices, BUNDLED_PRICES);
    svc.dispose();
  });

  it('a live fetch with other content fires onDidChange once; one with the same content as the bundled sheet stays quiet', async () => {
    net = stubNetwork({ 'openrouter.ai': openRouterOf(LIVE_PRICES) });
    const changed = new PricingService(dir, MANIFEST, '', BUNDLED_PRICES);
    const before = changed.version;
    const fired: string[] = [];
    changed.onDidChange((v) => fired.push(v));
    await changed.load();
    await settle();
    assert.deepEqual(changed.tokenPrices, LIVE_PRICES);
    assert.notEqual(changed.version, before);
    assert.deepEqual(fired, [changed.version]);
    changed.dispose();
    net.restore();

    net = stubNetwork({ 'openrouter.ai': openRouterOf(BUNDLED_PRICES) });
    const same = new PricingService(await tmpDir(), MANIFEST, '', BUNDLED_PRICES);
    const quiet: string[] = [];
    same.onDidChange((v) => quiet.push(v));
    await same.load();
    await settle();
    assert.deepEqual(quiet, [], 'the feed matches the snapshot: nothing to reprice');
    same.dispose();
  });

  it('still refreshes from OpenRouter first', async () => {
    net = stubNetwork({ 'openrouter.ai': openRouterOf(LIVE_PRICES) });
    const svc = new PricingService(dir, MANIFEST, '', BUNDLED_PRICES);
    await svc.load();
    await settle();
    assert.ok(net.urls.some((u) => u === 'https://openrouter.ai/api/v1/models'));
    svc.dispose();
  });
});
