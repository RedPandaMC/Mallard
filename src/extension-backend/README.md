# Mallard Extension Host (extension-backend)

The VS Code extension host: activation, log ingestion, storage, pricing, billing, alerting, and the bridge to the webview UI in `../extension-frontend`. Compiled into `dist/extension.js` by the same esbuild run that produces the webview bundle; there's no separate build for this directory.

## Entry point

`extension.ts` exports `activate()`, which:

1. Builds the dependency-injection container (`container.ts`, `buildContainer()`), wrapped in a try/catch so a startup failure shows a clear error instead of a silent "command not found".
2. Registers all `mallard.*` commands (dashboard, refresh, export, GitHub sign-in, restriction simulation, etc).
3. Sets up the status bar item, showing today's credits, budget severity colour, and restriction state.
4. Starts `UsageService`, which drives ingestion and keeps the dashboard, sidebar, and status bar in sync.

## Structure

```
extension-backend/
├── extension.ts    activate() entry point
├── config.ts       reads and validates mallard.* VS Code settings
├── container.ts    dependency-injection wiring for all services below
├── app/            orchestration: UsageService, config/layout stores, restriction engine, report generation
├── ingest/         log discovery, file watching, OTel parsing
├── store/          node:sqlite event storage (plus an in-memory fallback)
├── pricing/        pricing manifest and currency conversion
├── billing/        GitHub billing reconciliation
├── domain/         pure types, rule evaluation, restriction engine, forecasters
├── export/         metric export over MQTT/webhook
├── ui/             webview panel management and host <-> webview messaging
└── util/           logging, time/DST helpers, git detection, misc
```

## app/

`UsageService` (`app/UsageService.ts`) is the central orchestrator: it reads pre-aggregated usage groups through `SnapshotReader`, prices them at read time with the current `PricingService` manifest (`domain/pricing.ts`, `domain/snapshotSource.ts`), applies the active filter, computes budget and forecast, hands each unfiltered snapshot to the alerts, and emits a host-side `SnapshotData` (core + dims + billing facets, see `domain/types.ts`). The render-ready `chartData` is composed lazily in the `current` getter at the UI boundary, and GitHub billing rides its own `onDidChangeBilling` stream — a billing refresh never triggers a store re-read or a metric export. `ConfigService` (`app/ConfigService.ts`) is the one home for configuration: it reads the `mallard.*` VS Code settings through the table in `config/settings.ts` (which owns every default, range, enum and scope, and is checked against `package.json` by a test), returns the `UserConfig` view, writes back through `update()` and fires one `onDidChange` for every change; a pre-settings `config.json` is imported once by `ConfigImporter`, and `LayoutStore` keeps the dashboard layout in globalState; `AlertService` evaluates the built-in and flat alert rules for every unfiltered snapshot, keeps the velocity history and persists the alert cooldowns in globalState (`LegacyRulesImport` converts the alert rules of an old `config.json` once, at activation); `RestrictionEngine` owns the restriction popup state and decides it with the flat rules and that history; `EphemeralFlags` names the few machine-local globalState dismissal flags; `ReportGenerator` builds the standalone HTML export.

## ingest/

`IngestService` aggregates one `LogConnector` per data source: `CopilotConnector` for GitHub Copilot's OpenTelemetry export (a JSONL file or SQLite span DB, resolved from settings by `config.readCopilotOtel`) and `ClaudeCodeConnector` for Claude Code's JSONL session files. Both extend `BaseFileConnector`, whose `discover()` returns a discriminated ingest target (`ndjson` globs or a `sqlite` DB) that the base reads incrementally: NDJSON files through `ndjsonTail.ts` (a byte-offset tailer that never consumes an unterminated last line and re-reads a file that shrank or whose head changed) and a Copilot SQLite span database read-only through `store/sqlite/openReadOnly.ts`. Each file's progress is an `ingest_state` row in the store, so ingestion is idempotent across restarts. Copilot writes no usage by default; `ConnectorSetupGate` drives a generic detect → notify → enable flow over each connector's declared `SetupRequirement`s (e.g. `CopilotOtelRequirement`) to turn the exporter on. `locate.ts` handles platform-specific log directory discovery (including Snap and Flatpak paths).

## store/

`SqliteEventStore` (`store/sqlite/`) keeps events in `events.sqlite` in the extension's storage directory, through Node's built-in `node:sqlite` (VS Code 1.101+; `Db.ts` is the thin driver wrapper and `schema.ts` the schema, migrated by `PRAGMA user_version`). It is one synchronous connection in WAL mode: writes are batches of 2,000 rows or 15 ms inside `BEGIN IMMEDIATE` with an asynchronous jittered retry (so several VS Code windows share one file and take turns), and reads are SQL pre-aggregation (`GROUP BY` 15-minute UTC bucket, model, surface, source, repo, branch, language, attribution, tokens-known) in 7-day windows with a yield between them. Rows hold tokens and request counts only; **credits and cost are priced at read time** from the current pricing manifest, so a price update revalues all history. Retention is `mallard.dataRetentionDays` (raw rows older than that, or beyond `MAX_RAW_EVENTS`, are compacted into daily rolled rows by a periodic `compact`). `ingest_state` and a small `meta` table hold the per-file byte offsets and bookkeeping, and the database persists across VS Code sessions (only "Prepare for Uninstall" deletes it). `openEventStore.ts` falls back to `MemoryEventStore` (same semantics, no persistence) when `node:sqlite` is missing or the file was written by a newer Mallard, and `app/legacyDatabase.ts` keeps an old `events.duckdb` for one start and deletes it on the second (it is not imported). `FilterClauseBuilder` and `sqlite/filterSql.ts` turn a `RecordFilter` into SQL. Events carry an `attribution` column ('authoritative' | 'heuristic' | NULL): connectors apply the active-editor repo/branch heuristic only to live rows (an `ingest_state` row exists and ts is within `LIVE_WINDOW_MS`), never to backfill.

## pricing/

`PricingService` resolves the credit-multiplier manifest in priority order: a cache younger than 24 hours, then a remote fetch, then the bundled fallback copy, validating shape before use either way. The current manifest is what every snapshot read is priced with (`domain/pricing.ts` `priceUsage`/`createPricer`): when it changes, `UsageService` recomputes and all of history is revalued, and the exporter prices each batch with the same snapshot. `CurrencyService` fetches daily FX rates from Frankfurter for display currency conversion; metric exports always use USD regardless.

## billing/

`GitHubSession` obtains an auth token via VS Code's built-in session API (falling back to a user-supplied PAT). `GitHubUsageService` calls GitHub's Copilot quota and billing endpoints, returns results as a `neverthrow` `Result` (no throws), and caches per scope for 5 minutes with retry/backoff via `p-retry`.

## domain/

Framework-free core logic:

- `types.ts`: the shared data model (`UsageEvent`, `UsageSnapshot`, `UserConfig`, etc); `contracts.ts` holds `FlatAlertRule` and the other cross-stream contracts.
- `alertMetrics.ts`: the metric lookup flat alert rules read (snapshot plus the recent spend history, least-squares velocity included); `compare.ts`: the one comparison they use.
- `flatAlerts.ts`: flat alert rules: the fixed metric list, evaluation with per-rule cooldowns (plain `Record<string, number>` state, pruned by each rule's own cooldown), the built-in alerts as default rules, and the validator for `mallard.alerts.rules`. `flatRestriction.ts` is the pure restriction decision over the same rules (the stateful engine lives in `app/RestrictionEngine.ts`, since it needs vscode + file I/O — domain/ stays framework-free, now enforced by ESLint import boundaries). `flatAlertImport.ts` converts the rules of a pre-settings `config.json` once.
- `forecasters/`: pluggable month-end forecasters (linear regression, Holt-Winters seasonal).
- `aggregate.ts`, `budget.ts`, `chartData.ts`, `format.ts`: snapshot aggregation, budget/pace calculation, and chart-ready data shaping.

## export/

Pluggable metric export to a self-hosted Mallard server. `ExporterFactory` wires the configured transport (MQTT or webhook) and auth method into a `MetricExporter`; `AuthProvider` resolves credentials (API key, bearer token, or mTLS client cert) from settings and `SecretStorage`. `NullMetricExporter` is used when export is disabled, so callers never need to null-check.

## ui/

`DashboardPanel` hosts the pop-out editor-tab dashboard; `SidebarView` hosts the activity-bar panel. On the webview side, every chart (stock and extra) is declared once in `../extension-frontend/charts/registry.ts` — panel chrome, mount factory, dirty comparator, and layout defaults — and `main.ts` iterates the registry. Both render the same webview HTML (`webviewHtml.ts`) and talk to it through `dashboardBridge.ts`, which pushes `UsageSnapshot`/config/layout/restriction updates and relays filter and config changes back. Message shapes are defined once in `messaging.ts` and shared with `../extension-frontend` so both sides stay in sync.

## util/

Shared helpers with no domain logic of their own: `logger.ts` (tagged console logging), `time.ts` (DST-correct day bucketing via `Intl`), `repo.ts` (active git branch/repo detection), `nonce.ts` (webview CSP nonces), `vscodeHost.ts` (thin VS Code API wrappers), and `extensionDetector.ts` (remote-SSH Copilot-extension detection).

## Tests

Unit tests live in `../../test/unit/`, mirroring this structure: `connectors/` for `ingest/`, `forecasters/` for `domain/forecasters/`, `store/` for `store/`, plus top-level files like `flatAlerts.test.ts` (and `flatAlertsFrozen.test.ts`, which holds the old rules language's answers frozen as an oracle), `pricing.test.ts`, `metricExporter.test.ts`, and `usageService.test.ts`. Integration tests that exercise a real VS Code host live in `../../test/integration/`.

```bash
bun run check-types   # type-check both host and webview tsconfigs
bun run test:unit     # pure logic tests (mocha)
bun run test          # integration tests in a real VS Code host
```
