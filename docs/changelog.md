# Changelog

## Unreleased

### Fixed

- **GitHub sign-in no longer fails silently (#74).** Clicking Sign in showed nothing while VS Code waited for you,
  and nothing at all when the prompt was dismissed or the editor has no GitHub provider. A "waiting for GitHub
  sign-in" notification now shows while the prompt is open, and a sign-in that did not finish says why and offers
  to set a personal access token instead. The reason is also written to the Mallard output channel.
- **Cost accuracy for Claude Code.** Cache writes with the 1-hour lifetime (`cache_creation.ephemeral_1h_input_tokens`)
  are priced at 2x the input rate instead of 1.25x; they are stored in a new `cacheCreation1hTokens` column (the
  database upgrades in place, schema version 2) and added to the export. Thinking tokens (`output_tokens_details.thinking_tokens`)
  are read as the part of the output they are and are no longer charged a second time on top of it.
- **Compacted history keeps its hour.** Old usage is rolled up per 15 minutes instead of per day, so the
  "Usage by hour" and weekday views no longer pile every old request at midnight.
- **A false "Spending fast" alert on every fresh start.** The velocity alert fitted a
  line through "today's credits" at each refresh, so a first import (0 to 270 credits
  in seconds) read as millions of credits per hour. The rate now comes from the credits
  of requests made in the last hour, by their own timestamps.
- **Dashboard.** The heatmap opens on the newest week instead of the oldest; the By Model
  chart draws its bars and model names (the cheapest-equivalent ghost bar was thousands
  of times too long, and the names had no colour); the cost-type legend no longer runs
  into the ring; very narrow panes show one card per row instead of "$…".
- **The default range chip matches the data.** The page opened with "This month" lit
  while every chart showed all of history; it now opens on "All time". The month cards
  say which range they total ("Since Nov 24") and stop projecting from a range that
  starts mid-month; in Credits mode they show the cost beside the credits instead of
  repeating them.
- **Wording for Claude Code users.** The header, status pill and GitHub prompts no longer
  talk about Copilot when only Claude Code has data. Model names read "Claude Sonnet 4.5".
- **Live usage.** The dashboard, status bar and alerts follow new usage within seconds. They used to
  wait for the refresh timer (10 minutes by default) even though the events were already stored. A log
  folder that does not exist yet (a first Claude Code session after Mallard started) is looked for every
  30 seconds, so the first session appears without a reload. The empty state now describes both Claude Code
  and Copilot.
- **A damaged database no longer stops Mallard from starting.** If `events.sqlite` cannot be read
  (garbage or truncated), it is set aside as `events.sqlite.corrupt-<time>` (the newest one is kept), a
  fresh database is created, history is rebuilt from your logs, and one message says so. Before, the
  extension failed to activate and showed nothing.
- **Themes.** The dashboard now follows VS Code's light/dark theme when you switch it while the
  dashboard is open (it used to stay on the theme it opened with and render half-switched); the
  dashboard's own sun/moon toggle is a manual override that stays until you change it back. Secondary
  text meets 4.5:1 in both schemes, the status pill is no longer red when all is well, and under Windows
  High Contrast (forced colors) the activity squares keep their outlines and levels and the charts draw
  in the system colours instead of light grey on white.
- **Smaller fixes.** A currency with no exchange rate (a typo, or rates not fetched yet) is shown in USD
  instead of USD figures under another code; the four KPI cards share the full row; hiding every chart
  shows a message that points to Add chart; body text is 12 px at the smallest.
- **Commands.** Simulate Restriction and Show Onboarding say what they found, Enable
  Copilot Usage Tracking explains a missing Copilot Chat instead of printing VS Code's
  internal error, Show Detected Log Path counts locations, and the rebuild command is
  now "Clear and Rebuild Ingested Data".

### Changed

- **Charts: clearer.** The activity heatmap draws square cells at any panel size with
  GitHub-style month ticks. *Usage by weekday* is seven plain bars, and *Usage by hour*
  labels every third hour with a value axis.
- **`mallard.dailyCreditAlert` is off by default (0).** A fixed 50-credit daily limit
  tripped on a normal Claude Code day; set it to the limit that suits your plan.
- **Token prices work offline from the first start, with no API key.** A snapshot of
  per-token prices (`media/token-prices.json`) now ships in the extension as the
  baseline under the on-disk cache and the daily live fetch from OpenRouter and
  LiteLLM (both keyless). A weekly CI job (`bun run prices:refresh`) refreshes the
  snapshot through a pull request, refusing a feed with too few models or a
  price that moved by more than 10x. See the [pricing reference](./reference/pricing.md).
- **Friendly alert titles.** Alert notifications now read like sentences instead of
  `budget.percentOfBudget >= 0.8 (now 0.82)`: "You've used 82% of your monthly
  budget", "Daily credit alert: 52 credits used today (limit 50)", "Spending fast:
  about 101 credits/hour (limit 100)". Rules in `mallard.alerts.rules` take an
  optional `title` (up to 80 characters); without one the title comes from the
  metric ("Today's credits"), with units (`82%`, `1,250 credits`, money in your
  currency). The restriction popup, status bar and banner use the same words, still
  without a changing value.
- **VS Code 1.101 or newer is required.** Mallard's store is now `node:sqlite`,
  which ships inside VS Code's own Node runtime from 1.101 on. Older versions
  cannot load it; see
  [Mallard needs VS Code 1.101+](./guide/troubleshooting.md#vscode-version).
- **One small, universal package.** A single VSIX (about 1 MB) serves every platform,
  with no native code to install.
- **History starts fresh from your logs.** After updating, Mallard rebuilds history
  from the logs that are still on disk, so usage whose logs have rotated away is not
  carried over.
- **Costs reprice when prices change.** Events are stored with their tokens and
  request counts only; credits and cost are computed when you read them, from the
  current pricing manifest. A manifest update therefore revalues your whole history
  and the dashboard, status bar, alerts and export all agree.
- **Several windows share one store.** Every VS Code window reads and writes the
  same `events.sqlite` (writes from two windows take turns), and ingest resumes
  from a byte offset per log file instead of a timestamp.
- **ExperimentalWarning lines in the logs.** VS Code 1.101 to 1.115 run Node 22,
  where `node:sqlite` still prints `ExperimentalWarning` lines in the extension
  host log. They are harmless.
- **Freeform dashboard layout**: the analysis charts sit on a four-column grid.
  Drag a panel by its header, resize it from an edge or corner, and panels make room
  for each other. Hidden and empty panels leave the grid instead of leaving gaps, and
  a window narrower than 700 px shows one column without touching your layout.
- **Keyboard layout editing**: focus a panel's move handle, press `Space` or
  `Enter` to lift it, arrow keys to move it, `R` to switch to resizing, `Space`
  to drop and `Escape` to cancel; every step is announced to screen readers.
- **Layout storage**: the layout is saved as grid rectangles under
  `mallard.layout.v2` in extension storage.
### Added

- **Cross-platform hardening and a platform matrix in CI.** The unit suite now runs on Windows (x64, arm64),
  macOS (Apple silicon and Intel), Linux arm64 and Alpine/musl, and the VS Code integration suite on Linux,
  Windows and macOS. Atomic writes and database resets retry when Windows briefly locks a file, a watcher
  that hits the system limit falls back to the refresh interval with one warning, `~` works in
  `mallard.copilotOtelPath` and the certificate settings, and **Export Usage Data** refuses non-file
  destinations. The extension kind is declared as `workspace`. See
  [Supported platforms](./guide/platforms.md).

- **Event streaming (wire protocol v1)**: metric export is now a true stream.
  Each batch of freshly ingested events — priced, labeled, and deduplicated
  on-device — is published to the self-hosted server as it happens, chunked at
  100 events, with durable on-device retry. The server stores one InfluxDB
  point per event (`mallard_events`) tagged by credential label, connector,
  model, surface, language, repo, and branch; Grafana derives every aggregate. The
  v1 is the only wire version. Repo, branch, and language are calculated on the edge and
  travel with each event; credential-label attribution (API key / cert CN /
  JWT claim) exists only on the server.

- **Extra charts**: an **Add chart** button in the dashboard's analysis bar adds
  optional panels beyond the stock six: spend by repository, cost categories
  over time, tokens over time, and GitHub billing line items. Added charts drag,
  resize, and hide like the stock ones, and the arrangement persists in the
  extension's storage.
- **Language detection**: each live event is tagged with the active editor's
  language (VS Code languageId), using the same live-window rule as repo/branch
  attribution — backfilled history stays untagged. The language is a tag on every
  streamed event.
- **Repo attribution provenance**: every event now records *how* it got its repo.
  Claude Code events are attributed authoritatively from the working directory
  recorded in the log; Copilot events use the active-editor heuristic and are
  marked as such (`≈` in the repo dropdown and the repository chart). Backfilled
  history — first install, or a rebuild — is never attributed by the heuristic
  anymore: guessing a repo for usage that happened before the current editor
  state existed silently blamed the wrong repo, so those events now land in
  `unattributed` instead.
- **Static server credentials, first-class**: the self-hosted server now runs on
  plain env-var credentials by default (`SECRET_MANAGER_TYPE=static`) — a `.env`
  file or a Kubernetes Secret is a complete deployment. OpenBao remains the
  advanced backend for restart-free rotation.

### Changed

- **Usage history survives restarts**: the local event store is no longer wiped
  on every VS Code shutdown. History persists across restarts and outlives log
  rotation; startup gets faster because ingest resumes from its watermark instead
  of re-parsing everything. **Mallard: Prepare for Uninstall** remains the full
  wipe.
- **VS Code settings are the one place to configure Mallard**: budgets, alert
  thresholds, branch budgets, display preferences, currency, GitHub billing and
  the export fan-out targets are `mallard.*` settings (`mallard.monthlyBudget`,
  `mallard.includedCredits`, `mallard.dailyCreditAlert`, `mallard.alerts.*`,
  `mallard.branchBudgets`, `mallard.display.*`, `mallard.currency`,
  `mallard.export.webhookTargets` / `mqttTargets`, `mallard.githubBilling.mode`).
  Each setting has an explicit scope: user-level and synced for preferences,
  machine-only for anything that points at a server or a file. Mallard validates
  every value itself (ranges, enums, per-entry in lists), from one table that also
  generates `docs/reference/settings.md`. The dashboard layout stays in the
  extension's own storage, not in settings.
- **Export target credentials are keyed by a stable `id`** (in each
  `mallard.export.*Targets` entry), so renaming a target cannot orphan its
  credentials.
- **Settings now take effect live**: one configuration event drives every
  consumer, so changing `mallard.pricingManifestUrl`, the refresh interval, the
  GitHub billing org or any export setting applies without a reload. Only
  `mallard.enabledConnectors` and `mallard.dataRetentionDays` still ask for a
  window reload.
- **First-install defaults come from the settings**: the daily credit alert
  (50) and the velocity alert (100 credits/hour) are the defaults of their
  settings.
- **Billing on its own cadence**: a GitHub auth/billing refresh no longer forces
  a full usage recompute, chart rebuild, or metric export.
- **Alert rules are a flat list** in `mallard.alerts.rules`: each rule is `id`,
  `metric`, `op`, `value`, `cooldown`, `severity` and optionally `notify`,
  `restrict`, `clearBelow`, over a fixed list of metrics (today, month, budget
  percentage, forecast, velocity, the last 7 days, the current branch,
  `model:<id>` and `repo:<name>`). See the
  [alert rules reference](./reference/alert-rules.md).
- **Alert cooldowns persist**: they are kept in extension storage, so reloading
  the window no longer re-fires every active alert. Each entry lives exactly as
  long as its own rule's cooldown (not a flat 24 hours), and month-based alerts
  are keyed by year and month, so the 80 % budget alert cannot collide with the
  same month of another year. A rule on a metric that resets with the period
  (`today.*`, `month.*`, `budget.*`, `forecast.*`) fires again on the first
  snapshot of the new period.
- **One velocity**: the built-in velocity alert and `velocity.creditsPerHour` in
  your rules use the same least-squares rate over the last hour of snapshots. A
  rule fires again only once *more than* its cooldown has passed.
- **Velocity restrictions work**: a restriction on `velocity.creditsPerHour` never
  matched, because the restriction engine was not given the recent spend history.
  It is now, and **Mallard: Simulate Restriction State** reports from the same
  input. A restriction ends when its rule stops matching, or, with `clearBelow`,
  once the metric is below that number; the popup and banner name the rule's
  condition instead of a changing value.
- **Edit alert rules** opens the Settings editor on the alert settings.

### Fixed

- **`githubBilling.org` works**: `mallard.githubBilling.org` is read for org-level
  billing (user-level, so a workspace cannot override it), and changing it
  refreshes the billing data.
- **Settings out of range no longer slip through**: each setting has one valid
  range, enforced everywhere it is used.
- **Sidebar budget gauge**: the month-to-date gauge in the activity-bar panel
  read snapshot fields that don't exist, so it never rendered. It now shows spend
  against your monthly budget as designed.
- **"Don't show again" actually persists**: one-shot dismissals (the remote-SSH
  warning, onboarding, setup nudges) were erased by the shutdown wipe fixed
  above; they now stick.
- **Restriction popup**: snoozing a restriction no longer re-opens the popup
  immediately; it appears once per restriction and again when a snooze ends, and
  the status bar shows the snooze state. Filtered dashboard views no longer feed
  alerts or restriction rules.
- **Export reliability**: rotating a webhook key/token/secret or MQTT password now
  rebuilds the exporter (no window reload). Webhook `401`/`403`/`408`/`429` are
  retried, other `4xx` and redirects are fatal, and redirects are never followed.
  MQTT applies the CA file with password auth too, treats unreadable certificate
  files as a permanent error, and publishes event batches **without** `retain`
  (a retained delta kept only the latest batch for late subscribers). Per-target
  queue files can no longer collide, and "Prepare for Uninstall" now also removes
  per-target credentials and queued batches.
- Export, server URL and certificate settings are `machine`-scoped (a workspace can
  no longer set them); the extension declares limited untrusted/virtual-workspace
  support.

## 0.2.0 (2026-06-25)

### Added

- **Activity-bar sidebar panel**: replaces the placeholder tree view with a live
  WebviewView. Shows the month-to-date spend gauge (with severity colouring at 80 %
  and 100 % of budget) and a ranked model breakdown with duotone bars. Clicking the
  activity-bar icon opens the full dashboard; clicking "↗" in the panel header does
  the same.
- **Background log ingest**: the extension activates instantly, fires an initial
  snapshot with a `loading` status, then parses log files in the background. The
  status banner reads "Reading log files…" during the brief load and transitions to
  real data as soon as ingest finishes. Startup no longer blocks on log parsing.
- **`loading` status kind**: propagated from `ConnectorStatus` through
  `IngestService.getStatus()` to `ProviderStatusKind` and the dashboard status
  banner, so every surface shows the same loading state consistently.
- **CI/CD: `.vsix` artifact**: every push to `main` triggers a `package` job that
  runs `vsce package` (which auto-runs the production esbuild) and uploads
  `mallard-*.vsix` as a downloadable Actions artifact (90-day retention).

### Fixed

- **Extension activation crash**: `buildContainer` is now wrapped in a try/catch
  that surfaces a clear VS Code error message and stops command registration if
  startup fails, preventing silent "command not found" errors.
- **Dashboard layout**: restructured to match the design handoff: KPI cards, then
  the spend gauge beside the restriction banner (two-column `wv-gauge-row` grid),
  then the filter bar, then analysis controls, then the charts grid with a section
  label. Standalone model-list section removed (data is in the models chart panel).

### Changed

- Docs site no longer shows a redundant header navbar; the sidebar covers all
  navigation. Prev / Next page buttons appear at the bottom of every doc page.

---

## 0.1.4 (2026-06-25)

### Added

- **Remote session warning**: when Mallard detects it is running over Remote SSH
  or GitHub Codespaces and finds no Copilot log files, it shows a one-time warning
  explaining that Copilot logs live on the local machine and cannot be read from a
  remote container. A "Don't show again" option suppresses future warnings.
- **Multi-currency display**: costs are now formatted in the user's system locale
  currency rather than hard-coded USD.
- **HTML placeholders in alert messages**: the `message` field in restriction rules
  now accepts inline HTML for richer formatted notifications.
- Troubleshooting docs entry for the remote-SSH log-access limitation.

### Fixed

- **Reingest bug**: the file watcher was re-processing already-ingested lines after
  a log rotation event, causing duplicate events in the store.
- **CI test timeout**: the integration test suite was timing out on slow CI
  runners; the runner timeout has been raised and a flaky await removed.
- SVG asset duplication removed; unused generated files cleaned up.

---

## 0.1.3 (2026-06-23 to 24)

### Changed

- **SOLID/DRY/SoC refactor** (PR #17): `EventStore`, `IngestService`, and
  `UsageService` restructured to single-responsibility classes with explicit
  interfaces. Dependency injection throughout; no static state.
- 100 % branch coverage over the unit-tested core (domain, store, ingest, export
  logic) restored and enforced in CI after the rewrite. Host-integration layers
  (`ui/`, `billing/`, activation wiring) are exercised by the VS Code integration
  suite instead and excluded from the c8 gate.

---

## 0.1.2 (2026-06-22)

### Added

- **Claude Code connector improvements** (PR #14): closed capability gaps relative
  to the Copilot connector: model-key normalisation, thinking-token accounting,
  conversation-vs-tool split.
- Dark/light logo variants in the README, switching automatically via the GitHub
  markdown `#gh-dark-mode-only` / `#gh-light-mode-only` mechanism.

### Fixed

- **MQTT multi-instance topic collision**: two VS Code windows publishing to the
  same broker would overwrite each other's retained messages. A stable anonymous
  instance hash is now appended to the topic automatically.
- MQTT payload made schema-evolution-safe: unknown fields are preserved rather than
  stripped, allowing a broker to receive payloads from mixed extension versions.
- Duplicate `gen_ai.request.model` OTel attribute key removed (caused TS2783 error
  at compile time).

### Changed

- 100 % test coverage (statements / branches / functions / lines) achieved and
  enforced in CI for the unit-testable core. Files that require a live VS Code
  host (`ui/`, `billing/`, `extension.ts`, network transports) are covered by
  the integration suite and excluded from the c8 threshold, not held to 100 %.

---

## 0.1.1 (2026-06-21)

### Added

- **HTTP webhook transport**: set `mallard.metricExport.webhook.url` (HTTPS only)
  to POST metric payloads to any receiver. Each request includes an
  `X-Mallard-Signature-256` HMAC header for verification. Configurable retries with
  exponential backoff, extra headers, and an optional signing secret.
- **MQTT vector export**: set `mallard.metricExport.brokerUrl` to publish
  structured usage feature-vectors to a TLS MQTT broker (`mqtts://` or `wss://`).
  Supports username/password and mTLS client certificates.
- **Expanded alerting**: threshold escalation levels, snooze duration, and
  structured `conditions` shorthand (no DSL required). Alert rules support
  named `vars`, `groups`, and a `restrict` action that shows a restriction
  popup (it never disables Copilot — only creates friction).
- **Holt-Winters seasonal forecaster**: pluggable `Forecaster` seam; the
  triple-exponential method is selected automatically when enough history is present,
  falling back to linear regression.
- **Hourly timeline chart**: per-hour bar chart for the selected day range.
- **Model comparison ghost bar**: overlays the previous period's model spend
  against the current bar for instant visual comparison.
- **Branch-level budget**: budget ceiling configurable per Git branch pattern.
- **Multi-workspace support**: tracks usage per VS Code workspace; per-repo filter
  in the dashboard.
- **GitHub billing BYOK**: bring-your-own token option for GitHub billing
  reconciliation without the VS Code session flow.
- **Dashboard CSS-grid layout**: user can drag panels into a persistent grid
  arrangement. Layout resets via `Mallard: Clear All Data`.

### Changed

- MetricExporter extracted into its own injectable class (DI); no longer a
  static singleton.
- Flatpak and Snap VS Code log paths added to the Linux auto-discovery list.

---

## 0.1.0 (2026-06-12 to 14)

Initial public release.

### Features

- **Live dashboard**: opens as an activity-bar panel or a full editor-tab webview.
  KPI cards (total spend, requests, top model, daily average), a spend gauge, a
  30-day cost bar chart, a per-model breakdown, and a spend-by-cost-type doughnut. All aggregation runs in the extension
  host; charts below the fold initialise lazily.
- **Swiss duotone design**: Archivo display face, Hanken Grotesk body, IBM Plex
  Mono for labels and numbers. Cinnabar red (`#E5231B`) accent over a 6-stop
  greyscale ramp. Accessible contrast enforced; a `mallard.palette: "theme"`
  option derives the accent from the active VS Code colour theme.
- **Budget and alerts**: monthly budget cap, included-credits offset, daily-credit
  alert, and spending-velocity alert, all configured in the dashboard.
- **Restriction engine**: alert rules can trigger a `restrict` action that shows a
  popup prompting the user to slow down. It never disables Copilot; the condition
  clears or the user overrides for N minutes. Named scopes, a grace period, and a simulate command for testing
  rules before deploying them.
- **GitHub billing reconciliation**: optional sign-in via VS Code's session API
  surfaces your Copilot plan, included quota, and overage rate alongside the
  log-derived cost.
- **Exportable HTML report**: `Mallard: Export Monthly Report` generates a
  standalone, printable HTML file with the current snapshot.
- **Workspace-aware repo attribution**: each event is tagged with the active
  workspace and Git repo; the dashboard has a per-repo filter.
- **Pricing manifest**: bundled and refreshed daily from the canonical source;
  validated against a Zod schema before use.
- **Log auto-discovery**: searches standard VS Code, VS Code Insiders, VSCodium,
  VS Code Server, Flatpak, and Snap log locations on all platforms. Override via
  `mallard.copilotLogPath` or the folder-picker in `Mallard: Show Detected Log Path`.
- **CI/CD**: GitHub Actions workflow using Bun; type-check, lint, unit tests with
  c8 coverage, and integration tests on every pull request.
