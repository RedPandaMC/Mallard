import { strict as assert } from 'assert';
import { errAsync } from 'neverthrow';
import { AlertService } from '../../../src/extension-backend/app/AlertService';
import { UsageService } from '../../../src/extension-backend/app/UsageService';
import type { IConfigService } from '../../../src/extension-backend/app/ConfigService';
import { BillingError } from '../../../src/extension-backend/billing/GitHubUsageService';
import type { IBillingProvider } from '../../../src/extension-backend/billing/IBillingProvider';
import { DEFAULT_USER_CONFIG } from '../../../src/extension-backend/domain/types';
import type { IngestService } from '../../../src/extension-backend/ingest/IngestService';
import type { CurrencyService } from '../../../src/extension-backend/pricing/CurrencyService';
import type { PricingService } from '../../../src/extension-backend/pricing/PricingService';
import type { SnapshotReaderStore } from '../../../src/extension-backend/app/SnapshotReader';
import type { InsertTap } from '../../../src/extension-backend/wiring/ingestSink';
import { wireUsage } from '../../../src/extension-backend/wiring/wireUsage';
import type { WiringScope } from '../../../src/extension-backend/wiring/scope';

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

function scope(): WiringScope & { started: Array<() => void> } {
  return {
    context: { subscriptions: [] } as unknown as WiringScope['context'],
    storageDir: '/unused',
    started: [],
  };
}

const userConfig = {
  get: () => ({ ...DEFAULT_USER_CONFIG, monthlyBudget: 100 }),
  onDidChange: () => ({ dispose() {} }),
} as unknown as IConfigService;

describe('wireUsage', () => {
  function deps(over: { github?: IBillingProvider; errors?: string[] } = {}) {
    const refreshed: string[] = [];
    const currency = { currentRates: () => ({}) } as unknown as CurrencyService & { onRatesUpdated?: () => void };
    const ingest = {
      getStatus: () => ({ kind: 'ok' as const }),
      start: async () => {
        refreshed.push('ingest.start');
      },
      dispose() {},
    } as unknown as IngestService;
    const store = {
      aggregateRange: async () => {
        throw new Error('store unavailable');
      },
      timeBounds: async () => {
        throw new Error('store unavailable');
      },
      requestsByModelForBranch: async () => [],
      dataVersion: () => 0,
    } as unknown as SnapshotReaderStore;
    const github = over.github ?? ({
      fetch: () => errAsync(new BillingError('not-signed-in', 'Not signed in')),
      onDidChange: () => ({ dispose() {} }),
      dispose() {},
    } as unknown as IBillingProvider);
    const errors = over.errors ?? [];
    const logger = {
      debug() {},
      info() {},
      warn() {},
      error: (_tag: string, msg: string) => void errors.push(msg),
    };
    const tap: InsertTap = {};
    const s = scope();
    const alerts = new AlertService({ host: { showWarningMessage: async () => undefined }, config: () => userConfig.get() });
    const wired = wireUsage(s, {
      store,
      pricing: { pricePerCredit: 0.04, currentManifest: undefined, onDidChange: () => ({ dispose() {} }), snapshot: () => ({ manifest: { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} }, tokenPrices: undefined, pricePerCredit: 0.04, version: 'v' }) } as unknown as PricingService,
      ingest,
      userConfig,
      currency,
      github,
      alerts,
      tap,
      liveDebounceMs: 20,
      logger,
    });
    return { ...wired, currency, refreshed, errors, started: s.started, alerts, tap };
  }

  it('builds the UsageService with the injected alerts and registers its cleanup', () => {
    const { usage, started } = deps();
    assert.ok(usage instanceof UsageService);
    assert.equal(started.length, 2, 'the service and the live-recompute timer');
    started.forEach((stop) => stop());
  });

  it('refreshUsage runs a refresh and logs a failure as "<what> failed"', async () => {
    const errors: string[] = [];
    const { refreshUsage, started } = deps({ errors });
    refreshUsage('refresh after connector setup');
    await tick(30);
    assert.ok(errors.includes('refresh after connector setup failed'), errors.join(' | '));
    started[0]!();
  });

  it('recomputes when the background FX refresh lands new rates', async () => {
    const errors: string[] = [];
    const { currency, started } = deps({ errors });
    assert.equal(typeof currency.onRatesUpdated, 'function');
    currency.onRatesUpdated!();
    await tick(30);
    assert.ok(errors.includes('refresh after FX rates update failed'), errors.join(' | '));
    started[0]!();
  });

  it('recomputes shortly after an ingest pass, once for a burst of passes, and stops when disposed', async () => {
    const errors: string[] = [];
    const { tap, started } = deps({ errors });
    assert.equal(typeof tap.onPass, 'function');
    // The test store always fails a read, so each recompute that runs leaves one "failed" line behind.
    tap.onPass!(); tap.onPass!(); tap.onPass!();
    assert.equal(errors.filter((e) => e === 'recompute after live ingest failed').length, 0, 'not before the quiet time');
    await tick(120);
    assert.equal(errors.filter((e) => e === 'recompute after live ingest failed').length, 1, 'a burst becomes one recompute');
    tap.onPass!();
    started.forEach((stop) => stop()); // dispose before the timer fires
    await tick(120);
    assert.equal(errors.filter((e) => e === 'recompute after live ingest failed').length, 1, 'a disposed wiring recomputes nothing');
    assert.equal(tap.onPass, undefined);
  });
});
