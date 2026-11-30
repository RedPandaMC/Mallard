/**
 * Wires the usage service (ingest → store → snapshot) and the refresh paths
 * that feed it from outside: the background FX-rate refresh.
 */
import type { AlertService } from '../app/AlertService';
import { UsageService } from '../app/UsageService';
import type { IConfigService } from '../app/ConfigService';
import type { IBillingProvider } from '../billing/IBillingProvider';
import type { IngestService } from '../ingest/IngestService';
import type { InsertTap } from './ingestSink';
import type { CurrencyService } from '../pricing/CurrencyService';
import type { PricingService } from '../pricing/PricingService';
import { SnapshotReader } from '../app/SnapshotReader';
import type { SnapshotReaderStore } from '../app/SnapshotReader';
import { defaultLogger, Logger } from '../util/logger';
import { defaultVscodeHost } from '../util/vscodeHost';
import type { WiringScope } from './scope';

export interface UsageWiring {
  usage: UsageService;
  /** Fire-and-forget `usage.refresh()` that logs a failure as `"<what> failed"`. */
  refreshUsage: (what: string) => void;
}

export interface UsageWiringDeps {
  store: SnapshotReaderStore;
  pricing: PricingService;
  ingest: IngestService;
  userConfig: IConfigService;
  currency: CurrencyService;
  github: IBillingProvider;
  alerts: AlertService;
  /** Where a finished ingest pass announces itself; the dashboard recomputes shortly after. */
  tap: InsertTap;
  /** Quiet time after the last pass before recomputing (ms): a burst of session writes becomes one recompute. */
  liveDebounceMs?: number;
  logger?: Logger;
}

export const LIVE_RECOMPUTE_DEBOUNCE_MS = 1500;

export function wireUsage(scope: WiringScope, deps: UsageWiringDeps): UsageWiring {
  const { store, pricing, ingest, userConfig, currency, github, alerts, tap, liveDebounceMs = LIVE_RECOMPUTE_DEBOUNCE_MS, logger = defaultLogger } = deps;

  const usage = new UsageService(
    new SnapshotReader(store, pricing), pricing, ingest, userConfig, currency, github, defaultVscodeHost, logger, alerts,
  );
  scope.started.push(() => usage.dispose());

  const refreshUsage = (what: string): void => {
    usage.refresh().catch((err: unknown) => logger.error('usage', `${what} failed`, err));
  };
  // When the background FX refresh lands real rates, recompute so the dashboard
  // updates from the USD-only default it started with.
  currency.onRatesUpdated = () => refreshUsage('refresh after FX rates update');

  // Live usage: the connectors watch the log folders and store new rows within seconds, so recompute shortly
  // after each pass instead of leaving the dashboard, status bar and alerts to the refresh timer (10 minutes).
  let liveTimer: NodeJS.Timeout | undefined;
  tap.onPass = () => {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => {
      usage.recompute().catch((err: unknown) => logger.error('usage', 'recompute after live ingest failed', err));
    }, liveDebounceMs);
  };
  scope.started.push(() => {
    clearTimeout(liveTimer);
    delete tap.onPass;
  });

  return { usage, refreshUsage };
}
