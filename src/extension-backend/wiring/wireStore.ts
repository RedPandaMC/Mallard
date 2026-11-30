/**
 * Wires the data layer: pricing and FX feeds, the event store (+ its hourly
 * compaction) and the log connectors feeding it through the ingest service.
 * Construction order matters and is preserved from the original container:
 * pricing/FX load before the store opens, then the connectors are built over it.
 *
 * Rows are stored unpriced and priced when read, so the store never sees prices.
 */
import * as vscode from 'vscode';
import { MallardConfig, readCopilotOtel } from '../config';
import { handleLegacyDatabase } from '../app/legacyDatabase';
import type { IUsageStore } from '../domain/contracts';
import type { PricingManifest, TokenPrices } from '../domain/pricing';
import { ClaudeCodeConnector } from '../ingest/ClaudeCodeConnector';
import { ConnectorRegistry } from '../ingest/ConnectorRegistry';
import { CopilotConnector } from '../ingest/CopilotConnector';
import { CopilotOtelRequirement } from '../ingest/CopilotOtelRequirement';
import { IngestService } from '../ingest/IngestService';
import type { LogConnector } from '../ingest/LogConnector';
import { WorkspaceFolderMatcher } from '../ingest/WorkspaceFolderMatcher';
import { CurrencyService } from '../pricing/CurrencyService';
import { PricingService } from '../pricing/PricingService';
import { parseTokenPriceSnapshot } from '../pricing/tokenPriceSnapshot';
import { openEventStore } from '../store/openEventStore';
import { defaultLogger, Logger } from '../util/logger';
import { createIngestSink } from './ingestSink';
import type { InsertTap } from './ingestSink';
import type { WiringScope } from './scope';

/** How often the store rolls old raw events up into daily aggregates. */
export const COMPACT_INTERVAL_MS = 60 * 60 * 1000;

export interface StoreWiring {
  pricing: PricingService;
  currency: CurrencyService;
  store: IUsageStore;
  /** Set `onFresh` to receive every row an ingest stores for the first time (the metric export). */
  tap: InsertTap;
  ingest: IngestService;
  /** Every connector Mallard knows, enabled or not. */
  allConnectors: LogConnector[];
  /** The subset enabled by `mallard.enabledConnectors` (what is registered with ingest). */
  activeConnectors: LogConnector[];
}

export interface StoreWiringDeps {
  /** Settings snapshot taken at activation (feed URL, retention). */
  cfg: Pick<MallardConfig, 'pricingManifestUrl' | 'dataRetentionDays'>;
  bundledManifest: PricingManifest;
  /** The per-token price snapshot shipped in the extension (`loadBundledTokenPrices`); none means the compiled-in list prices only. */
  bundledTokenPrices?: TokenPrices;
  /** Ids of the connectors the user has enabled. */
  enabledConnectors: ReadonlySet<string>;
  logger?: Logger;
  /** Opens the event store; injectable so the "driver missing" start-up can be exercised. */
  openStore?: typeof openEventStore;
}

export async function wireStore(scope: WiringScope, deps: StoreWiringDeps): Promise<StoreWiring> {
  const { context, storageDir, started } = scope;
  const { cfg, bundledManifest, bundledTokenPrices, enabledConnectors, logger = defaultLogger, openStore = openEventStore } = deps;

  const pricing = new PricingService(storageDir, bundledManifest, cfg.pricingManifestUrl, bundledTokenPrices);
  const currency = new CurrencyService(storageDir);
  started.push(() => pricing.dispose(), () => currency.dispose());
  // Independent (pricing feed vs FX feed) — load their local caches in parallel
  // rather than awaiting one after the other. Neither blocks on the network now.
  await Promise.all([pricing.load(), currency.load()]);
  pricing.startDailyRefresh();
  currency.startDailyRefresh();

  const { store, unavailable, recovered } = await openStore(storageDir, { retentionDays: cfg.dataRetentionDays, logger });
  started.push(() => store.dispose());
  if (recovered) {
    // The usage database was unreadable: it is set aside and rebuilt from the logs on this very start.
    logger.warn('store', `events.sqlite was damaged (${recovered.reason}); moved to ${recovered.quarantinedTo} and rebuilt from the logs`);
    void vscode.window.showWarningMessage('Mallard: the usage database was damaged. It was set aside and is being rebuilt from your logs, so older history may be missing for a moment.');
  }
  if (unavailable) {
    // Mallard keeps working on an in-memory store; say once why history will not persist.
    logger.warn('store', unavailable.message);
    void vscode.window.showWarningMessage(`Mallard: ${unavailable.message}`);
  } else {
    // The old DuckDB file is not read any more: keep it for one start, drop it on the next.
    await handleLegacyDatabase({ storageDir, globalState: context.globalState, logger }).catch((err: unknown) =>
      logger.warn('legacy', 'could not handle the old events.duckdb', err),
    );
  }

  context.subscriptions.push(scheduleCompaction(store, COMPACT_INTERVAL_MS, logger));

  const tap: InsertTap = {};
  const sink = createIngestSink(store, tap, logger);
  const copilot = new CopilotConnector(sink, () => readCopilotOtel(), [new CopilotOtelRequirement()]);
  const claudeCode = new ClaudeCodeConnector(sink, new WorkspaceFolderMatcher(() => vscode.workspace.workspaceFolders));

  // Every connector exposes a canonical `.id`; enable/label off that so adding a
  // new usage source is one entry in this list, not four hardcoded id checks.
  const allConnectors: LogConnector[] = [copilot, claudeCode];
  const activeConnectors = allConnectors.filter((c) => enabledConnectors.has(c.id));
  const registry = new ConnectorRegistry();
  for (const c of activeConnectors) registry.register(c);
  const ingest = new IngestService(registry.build());

  return { pricing, currency, store, tap, ingest, allConnectors, activeConnectors };
}

/** Roll old raw events up on a timer; the returned disposable stops it. A failed run is logged, never thrown. */
export function scheduleCompaction(
  store: Pick<IUsageStore, 'compact'>,
  intervalMs: number = COMPACT_INTERVAL_MS,
  logger: Logger = defaultLogger,
): vscode.Disposable {
  const handle = setInterval(() => {
    store.compact().catch((err: unknown) => logger.error('store', 'compaction failed', err));
  }, intervalMs);
  return { dispose: () => clearInterval(handle) };
}

/** The pricing manifest shipped inside the extension, or an empty one when it cannot be read. */
export async function loadBundledManifest(context: Pick<vscode.ExtensionContext, 'extensionUri'>): Promise<PricingManifest> {
  const fallback: PricingManifest = { version: 1, pricePerCredit: 0.04, updatedAt: '', models: {} };
  const manifestPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'pricing-manifest.json');
  try {
    const raw = await vscode.workspace.fs.readFile(manifestPath);
    return JSON.parse(Buffer.from(raw).toString('utf8')) as PricingManifest;
  } catch {
    return fallback;
  }
}

/** The per-token price snapshot shipped inside the extension (`media/token-prices.json`), or none when it cannot be read. */
export async function loadBundledTokenPrices(context: Pick<vscode.ExtensionContext, 'extensionUri'>): Promise<TokenPrices> {
  const file = vscode.Uri.joinPath(context.extensionUri, 'media', 'token-prices.json');
  try {
    const raw = await vscode.workspace.fs.readFile(file);
    return parseTokenPriceSnapshot(JSON.parse(Buffer.from(raw).toString('utf8')))?.prices ?? {};
  } catch {
    return {};
  }
}
