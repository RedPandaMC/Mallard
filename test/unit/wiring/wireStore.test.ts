import { strict as assert } from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { LEGACY_SEEN_KEY } from '../../../src/extension-backend/app/legacyDatabase';
import { MemoryEventStore } from '../../../src/extension-backend/store/MemoryEventStore';
import { openEventStore } from '../../../src/extension-backend/store/openEventStore';
import { SqliteUnavailableError } from '../../../src/extension-backend/store/sqlite/Db';
import { makeMemento } from '../helpers';
import {
  COMPACT_INTERVAL_MS,
  loadBundledManifest,
  loadBundledTokenPrices,
  scheduleCompaction,
  wireStore,
} from '../../../src/extension-backend/wiring/wireStore';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- a mutable module object (an ES namespace import cannot be reassigned)
const https = require('https') as typeof import('https');

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const ws = vscode.workspace as Mutable<typeof vscode.workspace>;

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

describe('loadBundledManifest', () => {
  const orig = ws.fs;
  afterEach(() => {
    ws.fs = orig;
  });
  const context = { extensionUri: vscode.Uri.file('/ext') } as unknown as vscode.ExtensionContext;

  it('reads media/pricing-manifest.json from the extension', async () => {
    const read: string[] = [];
    ws.fs = {
      readFile: async (uri: vscode.Uri) => {
        read.push(uri.fsPath);
        return Buffer.from(JSON.stringify({ version: 3, pricePerCredit: 0.05, updatedAt: 'x', models: { a: 2 } }));
      },
    } as unknown as typeof ws.fs;

    const manifest = await loadBundledManifest(context);

    assert.deepEqual(read, ['/ext/media/pricing-manifest.json']);
    assert.deepEqual(manifest, { version: 3, pricePerCredit: 0.05, updatedAt: 'x', models: { a: 2 } });
  });

  it('falls back to an empty manifest when the file is missing or malformed', async () => {
    const expected = { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} };
    ws.fs = {
      readFile: async () => {
        throw new Error('ENOENT');
      },
    } as unknown as typeof ws.fs;
    assert.deepEqual(await loadBundledManifest(context), expected);

    ws.fs = { readFile: async () => Buffer.from('{ not json') } as unknown as typeof ws.fs;
    assert.deepEqual(await loadBundledManifest(context), expected);
  });
});

describe('loadBundledTokenPrices', () => {
  const orig = ws.fs;
  afterEach(() => {
    ws.fs = orig;
  });
  const context = { extensionUri: vscode.Uri.file('/ext') } as unknown as vscode.ExtensionContext;

  it('reads the prices of media/token-prices.json from the extension, dropping unusable entries', async () => {
    const read: string[] = [];
    ws.fs = {
      readFile: async (uri: vscode.Uri) => {
        read.push(uri.fsPath);
        return Buffer.from(
          JSON.stringify({ generatedAt: 't', source: 'openrouter', prices: { 'gpt-4.1': { input: 2e-6, output: 8e-6 }, broken: { input: 0, output: 1 } } }),
        );
      },
    } as unknown as typeof ws.fs;

    assert.deepEqual(await loadBundledTokenPrices(context), { 'gpt-4.1': { input: 2e-6, output: 8e-6 } });
    assert.deepEqual(read, ['/ext/media/token-prices.json']);
  });

  it('is empty when the file is missing, malformed or not a snapshot', async () => {
    ws.fs = { readFile: async () => { throw new Error('ENOENT'); } } as unknown as typeof ws.fs;
    assert.deepEqual(await loadBundledTokenPrices(context), {});
    ws.fs = { readFile: async () => Buffer.from('{ not json') } as unknown as typeof ws.fs;
    assert.deepEqual(await loadBundledTokenPrices(context), {});
    ws.fs = { readFile: async () => Buffer.from('{"prices": 5}') } as unknown as typeof ws.fs;
    assert.deepEqual(await loadBundledTokenPrices(context), {});
  });
});

/** Keeps the pricing feeds off the real network and records which URLs wireStore's pricing service asked for. */
function stubNetwork(): { urls: string[]; restore(): void } {
  const urls: string[] = [];
  const orig = https.get;
  https.get = ((url: unknown) => {
    urls.push(String(url));
    return { on() { return this; }, destroy() { return this; } };
  }) as unknown as typeof https.get;
  return { urls, restore: () => { https.get = orig; } };
}

describe('scheduleCompaction', () => {
  it('compacts the store on every interval until disposed', async () => {
    let compactions = 0;
    const timer = scheduleCompaction({ compact: async () => void compactions++ }, 5);
    await tick(40);
    timer.dispose();
    const seen = compactions;
    assert.ok(seen >= 2, `compacted repeatedly (${seen})`);

    await tick(30);
    assert.equal(compactions, seen, 'no compaction after dispose');
  });

  it('defaults to hourly', () => {
    assert.equal(COMPACT_INTERVAL_MS, 60 * 60 * 1000);
  });

  it('logs a failed compaction instead of leaving a rejected promise behind, and keeps going', async () => {
    const errors: string[] = [];
    const logger = { debug() {}, info() {}, warn() {}, error: (_t: string, m: string) => void errors.push(m) };
    let runs = 0;
    const timer = scheduleCompaction({ compact: async () => { runs++; throw new Error('database is locked'); } }, 5, logger);
    await tick(40);
    timer.dispose();
    assert.ok(runs >= 2, `still scheduled after a failure (${runs})`);
    assert.ok(errors.length >= 2 && errors.every((m) => m === 'compaction failed'), errors.join('|'));
  });
});

describe('wireStore', () => {
  it('registers only the enabled connectors, schedules compaction, and records its cleanups', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-wire-store-'));
    const started: Array<() => void> = [];
    const context = { subscriptions: [] as Array<{ dispose(): void }> } as unknown as vscode.ExtensionContext;
    try {
      const wired = await wireStore(
        { context, storageDir: dir, started },
        {
          cfg: { pricingManifestUrl: '', dataRetentionDays: 90 },
          bundledManifest: { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} },
          bundledTokenPrices: { 'gpt-4.1': { input: 2e-6, output: 8e-6 } },
          enabledConnectors: new Set(['claude-code']),
        },
      );
      assert.deepEqual(wired.pricing.tokenPrices, { 'gpt-4.1': { input: 2e-6, output: 8e-6 } }, 'the bundled snapshot is the pricing baseline');

      assert.deepEqual(wired.allConnectors.map((c) => c.id), ['copilot', 'claude-code']);
      assert.deepEqual(wired.activeConnectors.map((c) => c.id), ['claude-code']);
      assert.deepEqual(
        (wired.ingest as unknown as { connectors: Array<{ id: string }> }).connectors.map((c) => c.id),
        ['claude-code'],
      );
      assert.equal(context.subscriptions.length, 1, 'the compaction timer');
      assert.equal(started.length, 3, 'pricing, currency and the store each register a cleanup');
    } finally {
      for (const d of context.subscriptions) d.dispose();
      for (const cleanup of [...started].reverse()) cleanup();
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('registers nothing with ingest when every connector is disabled', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-wire-store-'));
    const started: Array<() => void> = [];
    const context = { subscriptions: [] as Array<{ dispose(): void }> } as unknown as vscode.ExtensionContext;
    try {
      const wired = await wireStore(
        { context, storageDir: dir, started },
        {
          cfg: { pricingManifestUrl: '', dataRetentionDays: 90 },
          bundledManifest: { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} },
          enabledConnectors: new Set(),
        },
      );
      assert.deepEqual(wired.activeConnectors, []);
      assert.equal(wired.allConnectors.length, 2);
    } finally {
      for (const d of context.subscriptions) d.dispose();
      for (const cleanup of [...started].reverse()) cleanup();
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  describe('the store and what surrounds it', () => {
    async function wire(over: { openStore?: typeof openEventStore; globalState?: vscode.Memento; cfgUrl?: string } = {}) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-wire-store-'));
      const started: Array<() => void> = [];
      const context = { subscriptions: [] as Array<{ dispose(): void }>, globalState: over.globalState ?? makeMemento() } as unknown as vscode.ExtensionContext;
      const wired = await wireStore(
        { context, storageDir: dir, started },
        {
          cfg: { pricingManifestUrl: over.cfgUrl ?? '', dataRetentionDays: 90 },
          bundledManifest: { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} },
          enabledConnectors: new Set(),
          logger: { debug() {}, info() {}, warn() {}, error() {} },
          ...(over.openStore ? { openStore: over.openStore } : {}),
        },
      );
      const cleanup = async (): Promise<void> => {
        for (const d of context.subscriptions) d.dispose();
        for (const c of [...started].reverse()) c();
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      };
      return { wired, dir, context, cleanup };
    }

    const win = vscode.window as unknown as Record<string, unknown>;
    const realWarning = win['showWarningMessage'];
    let net: ReturnType<typeof stubNetwork>;
    let warnings: string[];
    beforeEach(() => {
      net = stubNetwork();
      warnings = [];
      win['showWarningMessage'] = async (m: string) => void warnings.push(m);
    });
    afterEach(() => {
      net.restore();
      win['showWarningMessage'] = realWarning;
    });

    it('refreshes the price manifest from the DEFAULT location when the setting is blank (it used to switch the refresh off)', async () => {
      const { cleanup } = await wire({ cfgUrl: '' });
      try {
        await tick(30);
        assert.ok(net.urls.some((u) => u.includes('raw.githubusercontent.com/RelativelyUnknown/mallard/main/media/pricing-manifest.json')), net.urls.join('\n'));
      } finally {
        await cleanup();
      }
    });

    it('uses the configured location when there is one', async () => {
      const { cleanup } = await wire({ cfgUrl: 'https://prices.example/m.json' });
      try {
        await tick(30);
        assert.ok(net.urls.includes('https://prices.example/m.json'), net.urls.join('\n'));
      } finally {
        await cleanup();
      }
    });

    it('opens the SQLite store with the retention setting, and does not warn', async () => {
      const { wired, cleanup } = await wire();
      try {
        assert.ok(!(wired.store instanceof MemoryEventStore));
        assert.deepEqual(warnings, []);
        assert.equal(await wired.store.countEvents(), 0);
      } finally {
        await cleanup();
      }
    });

    it('when the driver is missing: one actionable warning, a working in-memory store, and the app carries on', async () => {
      const unavailable = new SqliteUnavailableError('test');
      const { wired, cleanup } = await wire({
        openStore: async () => ({ store: new MemoryEventStore(), unavailable }),
      });
      try {
        assert.equal(warnings.length, 1);
        assert.ok(String(warnings[0]).includes('Update VS Code to 1.101'));
        assert.ok(wired.store instanceof MemoryEventStore);
        assert.equal(wired.allConnectors.length, 2);
      } finally {
        await cleanup();
      }
    });

    it('a damaged database that was set aside and rebuilt: one warning that says so, and the store is the fresh SQLite one', async () => {
      const real = await openEventStore(':memory:');
      const { wired, cleanup } = await wire({
        openStore: async () => ({ store: real.store as never, recovered: { quarantinedTo: '/s/events.sqlite.corrupt-1', reason: 'file is not a database' } }),
      });
      try {
        assert.equal(warnings.length, 1);
        assert.match(String(warnings[0]), /usage database was damaged/);
        assert.ok(!(wired.store instanceof MemoryEventStore));
      } finally {
        await cleanup();
      }
    });

    it('real openEventStore + a loader that fails gives the same single warning', async () => {
      const { cleanup } = await wire({
        openStore: (dir, opts) => openEventStore(dir, { ...opts, loader: () => { throw new Error('no node:sqlite here'); } }),
      });
      try {
        assert.equal(warnings.length, 1);
      } finally {
        await cleanup();
      }
    });

    it('leaves the old events.duckdb alone at the first start that sees it and removes it at the next', async () => {
      const state = makeMemento();
      const first = await wire({ globalState: state });
      await fs.writeFile(path.join(first.dir, 'events.duckdb'), 'old');
      await first.cleanup();

      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-wire-legacy-'));
      await fs.writeFile(path.join(dir, 'events.duckdb'), 'old');
      await fs.writeFile(path.join(dir, 'events.duckdb.wal'), 'wal');
      const run = async (): Promise<void> => {
        const started: Array<() => void> = [];
        const context = { subscriptions: [] as Array<{ dispose(): void }>, globalState: state } as unknown as vscode.ExtensionContext;
        await wireStore(
          { context, storageDir: dir, started },
          {
            cfg: { pricingManifestUrl: '', dataRetentionDays: 90 },
            bundledManifest: { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} },
            enabledConnectors: new Set(),
            logger: { debug() {}, info() {}, warn() {}, error() {} },
          },
        );
        for (const d of context.subscriptions) d.dispose();
        for (const c of [...started].reverse()) c();
        await tick(30); // let the SQLite store finish closing before the next open
      };
      try {
        await run();
        assert.deepEqual((await fs.readdir(dir)).filter((f) => f.startsWith('events.duckdb')).sort(), ['events.duckdb', 'events.duckdb.wal']);
        assert.equal(state.get(LEGACY_SEEN_KEY), true);
        await run();
        assert.deepEqual((await fs.readdir(dir)).filter((f) => f.startsWith('events.duckdb')), []);
      } finally {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });

    it('does not touch the old database when the SQLite store could not open (a downgrade stays possible)', async () => {
      const state = makeMemento();
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-wire-legacy2-'));
      await fs.writeFile(path.join(dir, 'events.duckdb'), 'old');
      const started: Array<() => void> = [];
      const context = { subscriptions: [] as Array<{ dispose(): void }>, globalState: state } as unknown as vscode.ExtensionContext;
      try {
        for (let i = 0; i < 2; i++) {
          await wireStore(
            { context, storageDir: dir, started },
            {
              cfg: { pricingManifestUrl: '', dataRetentionDays: 90 },
              bundledManifest: { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} },
              enabledConnectors: new Set(),
              logger: { debug() {}, info() {}, warn() {}, error() {} },
              openStore: async () => ({ store: new MemoryEventStore(), unavailable: new SqliteUnavailableError('test') }),
            },
          );
        }
        assert.deepEqual(await fs.readdir(dir), ['events.duckdb']);
        assert.equal(state.get(LEGACY_SEEN_KEY), undefined);
      } finally {
        for (const d of context.subscriptions) d.dispose();
        for (const c of [...started].reverse()) c();
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });

    it('an unexpected failure handling the old database is logged, not fatal', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mallard-wire-legacy3-'));
      await fs.writeFile(path.join(dir, 'events.duckdb'), 'old');
      const started: Array<() => void> = [];
      const warns: string[] = [];
      const brokenState = { get: () => undefined, update: async () => { throw new Error('state is read-only'); }, keys: () => [] } as unknown as vscode.Memento;
      const context = { subscriptions: [] as Array<{ dispose(): void }>, globalState: brokenState } as unknown as vscode.ExtensionContext;
      try {
        await wireStore(
          { context, storageDir: dir, started },
          {
            cfg: { pricingManifestUrl: '', dataRetentionDays: 90 },
            bundledManifest: { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} },
            enabledConnectors: new Set(),
            logger: { debug() {}, info() {}, warn: (_t: string, m: string) => void warns.push(m), error() {} },
          },
        );
        assert.ok(warns.some((w) => w.includes('could not handle the old events.duckdb')), warns.join('|'));
      } finally {
        for (const d of context.subscriptions) d.dispose();
        for (const c of [...started].reverse()) c();
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });
  });
});
