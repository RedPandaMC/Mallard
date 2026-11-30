# Golden recordings: intended differences

`test/golden/expected/` froze what the old stack (DuckDB store, ingest-time pricing, JSON rules,
`config.json`, `layout.ts`) produced for the synthetic fixtures in `test/golden/fixtures/`. The later
streams re-implemented `test/golden/pipeline.ts` against their own code and had to reproduce every
recording **except** the items below. Anything that differed and is not listed here is a regression.
Where a stream applied a difference it re-recorded the affected files (D18: layout, D19: alerts, **A3a:
the data pipeline, see the section "A3a: the cutover" after the D entries**).

Each entry says what is recorded today, what the refactor may change it to, and what to compare
instead. IDs (`D1`...) are for cross-reference from PRs; `B1`... are bugs in today's behaviour that
the recordings pin (record current behaviour, do not fix in Phase 1a).

## How the goldens work

| | |
|---|---|
| Fixtures | `test/golden/fixtures/` (made-up data). Regenerate with `npx tsx test/golden/generate-fixtures.ts`; `test/unit/golden/fixtures.test.ts` fails if the files drift from the generator. |
| Harness | `test/golden/pipeline.ts`: `ingestFixtures`, `snapshot`/`snapshotRecord`, `exportCsv`, `exportJson`, `streamBatch`, `alertSequence`, `layoutVectors` (+ `usageSnapshot`, `compact`, `pricingVectors`). `goldens.ts` lists exactly what is recorded. Since A3a it drives the real stack: the tailer-based connectors, `SqliteEventStore`, `SnapshotReader` + `UsageService`, `priceUsage`, `exportUsageData` and `buildStreamBatch`, with the frozen pricing inputs applied at read time. |
| Re-record | `npx tsx test/golden/record.ts` (or `bun run golden:record`). Deterministic: re-running on an unchanged tree changes no file. `npx tsx test/golden/recordAlerts.ts` re-records ONLY `alerts*.json`. |
| Check | `test/unit/golden/*.test.ts` recompute each golden in all six zones (UTC, America/Los_Angeles, Asia/Kolkata, Australia/Lord_Howe, Pacific/Auckland, Pacific/Chatham) and diff against `expected/`. They run in `npx c8 mocha` and under any ambient `TZ`. |
| File names | `<name>.json` when the output is identical in all six zones, `<name>.<zone>.json` (`/` becomes `_`) when it depends on the zone. `canon()` sorts keys and rounds floats to 10 significant digits. |
| Time | Zone pinned per call (`withTz`), `Date.now()` frozen (`withClock`), `new Date()` frozen only around `buildStreamBatch` (`withFrozenDateSync`; since A3a `sent_at` and the offset both come from that one instant). Ingest passes run at 2026-11-02T06:00Z (backfill) and 06:30Z (live); snapshot `now`s are local wall times (`scenarios.ts`: main, month-end, month-start, dst-day, dst-midnight). |
| Ids | Copilot NDJSON ids embed `fileKeyOf(absolute path)`; the harness rewrites that key to `{otel.jsonl}`, `{otel-map.jsonl}`. A new stack that keeps the id format only needs the same relabelling (the key is a pure function of the path). |
| Normalised | Order that DuckDB left unspecified is sorted before recording (see **U1**; the new engine orders ties by name itself). |

Recorded names: `events` (mapped events, persisted rows, per-pass report), `snapshots` (SnapshotSourceData: 19 filters at `main`, 4 at each of four edge nows), `usage` (composed wire snapshot, 4 configurations), `export` (CSV + JSON), `stream-events` / `stream-envelope` (wire batches), `compaction` (rollup rows + snapshots), `branches`, `alerts` (built-in alerts, alert rules and restriction states over a 15-step series), `layout`, `pricing`.

---

## D. Differences the refactor may introduce

### D1 Read-time repricing: history reprices, cost is no longer frozen at ingest
- **Today:** `credits`, `cost`, `costByCategory` are computed once by the connector with the prices of that moment and stored. `events` / `stored` / `export` / `stream-*` carry them.
- **After:** rows keep tokens and `requests`; credits and cost are computed at read time from the current `PricingSnapshot`.
- **Compare instead:** feed the new stack the frozen `fixtures/pricing/*` and expect today's numbers (the recordings were made with exactly those inputs, so equality holds to the 10-digit rounding). Separately assert that changing the price feed changes old rows' cost. Where an old row depended on a price that has since been replaced (not the case for fixtures), the new value wins.

### D2 Cache and thinking tokens are persisted
- **Today:** `stored` (what the store reads back) has `cacheCreationTokens`, `cacheReadTokens`, `thinkingTokens` = `null` for every row; only `events` (the mapped events) and the wire `stream-events` carry them (`msg_m02`, `msg_stream1`, `msg_m05`...).
- **After:** `stored` equals `events` for those fields. `export` rows may gain the three columns.
- **Compare instead:** `stored[].{prompt,completion}Tokens`, credits, cost against today; the three new fields against `events`.

### D3 Claude cost on rolled-up rows
- **Today (`compaction`):** a rolled row's `cost` is the sum of per-event costs priced when each event was ingested, but its tokens are only prompt + completion (cache/thinking are dropped).
- **After:** rollups sum all token columns and `requests`, and price the sum at read time.
- **Compare instead:** Claude rolled rows' `cost`/`costByCategory` within a small relative tolerance (per-token prices are linear, so pricing the summed tokens should equal the sum of per-event costs up to float rounding; any larger gap is a real difference). Everything else on rolled rows (`promptTokens`, `completionTokens`, `credits`) must match exactly except D4/D5.

### D4 Copilot fallback `costByCategory` split on rollup rows is approximate
- **Today:** events whose model has no token price get `cost = credits x pricePerCredit` and a per-event input/output split by token ratio; a rolled row sums those splits (`roll:2026-01-06:o3-mini:...` records `{input 0.01056, output 0.00264}`).
- **After:** the split of a rolled row is computed once from the rolled token totals.
- **Compare instead:** `cost` exactly; `costByCategory` per category within the spread between "sum of per-event splits" and "split of the sums" (only rows that merge events with different token ratios differ).

### D5 (retired) Rolled-up rows land in hour 0 (and now carry no branch/language)
- **Update:** rollups are now per 15-minute UTC bucket (`roll:<bucketStart>:...`), so hourly, weekday and daily views of compacted history equal the uncompacted ones. The text below records the original quirk; branch/language still roll away.
- **Today:** a rolled row has `ts` = local midnight, so every rolled credit shows up in `hourly[0]` (`compaction.*.snapshots[0].data.hourly`: 245.8 of 573.7 credits at hour 0 in UTC) and `weekday`/`daily` use that midnight. Rolled rows drop `branch` and `language`; zero-token days store `promptTokens: 0` rather than `null`.
- **After:** the same quirk is acceptable (rollups per local day), including the dropped branch/language and 0-vs-null token columns. If rollups gain an hour or keep branch, the hourly and branch goldens change accordingly.
- **Compare instead:** daily totals (`daily`, `totals`, `models`, `repos`, `sankey`) exactly; `hourly` only for non-rolled days.

### D6 Event counts after compaction count requests again (today: rolled rows)
- **Today:** `totals.*.eventCount`, `daily[].eventCount`, `sankey[].count` count stored rows, so a rolled day counts as 1 however many requests it holds (`compaction.*`: 147 rows for 162 requests).
- **After:** rollups sum `requests`, so counts return to the number of requests.
- **Compare instead:** the `compaction` goldens' counts against the `events` count; credits/cost/tokens must match today.

### D7 Built-in velocity implementation unified
- **Today:** the built-in alert uses first-to-last (`alerts.*` step 23:00: "about 100 credits/hour"); rules use the least-squares slope of `ctx.velocity.creditsPerHour` (same step: `Rule velocity 101.10 cr/h`; at 22:40 only the rule fires, the built-in does not).
- **After:** both use the least-squares implementation.
- **Compare instead:** the built-in velocity alert fires at the steps where the rule-based (least-squares) velocity crosses the threshold; its number is the least-squares one. All other alert steps must match.

### D8 Cooldown keys are `YYYY-MM` and cooldowns persist
- **Today:** monthly budget keys are `budget-80-<getMonth()>` / `budget-100-<getMonth()>` (month index only, collides across years); daily key is `daily-<toDateString()>`; the cooldown map lives in memory and is lost on reload, and entries older than 24 h are pruned regardless of their rule's cooldown.
- **After:** `YYYY-MM` month keys, state in `globalState`, pruning by each rule's cooldown.
- **Compare instead:** the toast sequence in `alerts.*` is unchanged (the keys are internal). The month rollover steps (23:30 to 01:00 on 31 Jan to 1 Feb) must still re-fire the 80 % alert immediately under the new month key.

### D9 Claude partial-usage: later lines of an already-stored message upsert with max tokens
- **Today:** `msg_late` was first seen with `output_tokens 5`; later lines (180, then 400, with a `tool_use`) arrive in the next pass and are ignored (`INSERT OR IGNORE`). Recorded: `completionTokens 5`, surface `chat`, cost 0.002775. See **B1**.
- **After:** `ON CONFLICT DO UPDATE SET tokens = max(...)`.
- **Compare instead:** expect `msg_late` with `completionTokens 400` (cost 0.0087 at the fixture prices); nothing else changes. Surface after the upsert is unspecified (`chat` kept, or `agent` if the merge also keeps the tool-use signal).

### D10 `estimated` is always true / derived
- **Today:** every recorded event has `estimated: true`; `snapshots[].data.estimatedEventCount == totals.all.eventCount`.
- **After:** derived as `true`; no column.
- **Compare instead:** nothing; keep reporting `true`.

### D11 TS NDJSON streamer: byte offsets, unterminated lines, late lines, heterogeneous JSON
Several recorded behaviours come from DuckDB's `read_ndjson` + the timestamp watermark and change with the streamer. Compare the **final** event set after both passes, not per-pass counts:
- **Unterminated last line.** Today a complete JSON last line without `\n` is ingested in the backfill (`msg_unterm`, `passes[0].inserted.claude`); the streamer defers it until the newline arrives (pass 2 supplies it). A truncated tail is dropped today and completed by pass 2 (`msg_cut`, `msg_postcut`); the streamer ends in the same place. Expected final set: identical ids and values; only `passes[*].inserted` may move between passes.
- **Late line older than the watermark** (`msg_old_late`, ts 2026-01-02, new id, appended in pass 2): today skipped forever (**B2**). The streamer reads it: expect one extra event (sonnet-4-5, 77/33 tokens, repo alpha, branch main, credits 6).
- **Attribute shapes and number-like strings** (**B3**, **B4**): `otel-mixed.jsonl` yields two events (`mix-001` gpt-4o prompt 10, `mix-002` prompt 11) instead of none; `map-007` gets tokens 55/6 and token-priced cost 0.0001975 instead of null tokens and the credit-based 0.0132.
- **Timestamps** that DuckDB infers as typed columns (naive `2026-03-02 08:30:00.250`, offset `-08:00`) must still resolve to the same instants (`map-003`, `map-004`).
- **Ids that embed a path hash** keep their format (`local:<fileKey>:<spanId>`); the live-attribution rule keys off "an `ingest_state` row exists" instead of the `<connector>:watermark` meta row (same observable result: backfill rows get no heuristic repo, live rows do: `msg_live1`, `live-002`).

### D12 Export formats come from TypeScript, not DuckDB `COPY`
- **Today:** CSV header `id,ts,modelId,surface,source,credits,cost,promptTokens,completionTokens,estimated,repo,costByCategory,branch,attribution,language`; doubles print DuckDB-style (`15.0`, `0.0027500000000000003`); `costByCategory` is a quoted JSON string in both formats; JSON export is newline-delimited rows (parsed in `export.json`); rows are `ORDER BY ts DESC` (ties unordered; the recording sorts by ts desc then id).
- **After:** `exportTo` streams CSV/JSON from TS.
- **Compare instead:** same columns in the same order (plus the D2 token columns), values equal numerically, same row set and ts-descending order. Number formatting (`15` vs `15.0`), null rendering and quoting may differ as long as the file parses to the same values.

### D13 Wire batches: pricing at send time, `tz_offset_minutes` at `sent_at`
- **Today:** events are priced at ingest and `tz_offset_minutes = -new Date().getTimezoneOffset()` reads the real clock, not `sent_at` (**B5**). The recordings pin it by freezing `Date`.
- **After:** price at `buildStreamBatch` with the current snapshot; compute the offset at `sent_at`.
- **Compare instead:** `stream-events` byte-for-byte (after D1/D2, the three token fields are present exactly as recorded); `stream-envelope` equal when `sent_at` is the recorded `now`.

### D14 Snapshot read semantics to copy exactly (not differences, but easy to lose)
Listed so Stream A1's `buildSnapshotSource` can be checked against `snapshots.*`:
- `dims` are scoped to the range filter only, and a filtered read with no range gets the default window `[startOf(now - 365 d), now + 1 d)` (`read.recordFilter.range`). Consequence today: any non-range filter hides models that only occur older than a year from `dims.models` (18 models unfiltered, 16 with a model filter at `main`). Keep, or list the change here.
- Null repo is `unattributed`; `tokens` is prompt + completion only; `sankey` needs `credits > 0`; `categories` keep only `cost > 0`; `heuristicShare` is cost-weighted; `hourly` omits empty hours; weekday 0 = Sunday; local day/hour/weekday bucketing is DST-correct (see the `dst-*` nows and `range-dst-*` filters; the repeated 02:xx hour on fall-back days is one bucket).

### D15 Alerts and restriction (Stream C)
- **Flat rules replace the JSON rules language.** `alerts.*` rule steps (`busy-day`, `month-escalation` thresholds, `sonnet-heavy` keyed metric, `velocity-rule`) are the flat-convertible ones. Messages become fixed-format instead of `{{ template }}` renders (`Busy day: 95 credits so far`, `Month at 235 credits`, `Sonnet used 183.60 credits`, `Rule velocity 101.10 cr/h` change text). Compare `ruleId`/severity/firing step, not text. Rules the converter cannot express (`requiresAuth`, `groups`, `vars`, `active`, multi-condition `when`) are reported instead of converted (`needs-signin` never fires in the recording because billing is signed out).
- **Restriction receives history.** `restrict-velocity` (`velocity.creditsPerHour > 1`) never matches today because `container.ts` passes no history (**B6**); after, it matches whenever history shows a rate above 1, so restriction steps from 22:30 may differ. Compare all other restriction states exactly (`restrict-heavy-day` at 23:00, `restrict-over-budget` at 23:30 with the snooze, `restrict-snoozed` after its `snoozeUntil`).
- **Auto re-enable** uses "metric stops matching or falls below `clearBelow`" instead of `reEnableWhen`; `restrict-over-budget` clears at 00:00 in the recording because the month reset drops the budget percentage below the `reEnableWhen` of 0.9.

### D16 Layout (Stream D) — applied, see D18
- `layout.json` records `normalizeLayout`, `configPanelsToLayout`, `layoutToConfigPanels` for old shapes (`span`/`hidden`/`size`, `gridColumn` strings, duplicates, unknown ids, bad spans, `columns`). The v1-to-v2 migrator must map these to `{id, x, y, w, h, hidden}` preserving: order, unknown ids, hidden flags, span-to-`w` (clamped to the column count) and size-tier-to-`h`. Compare the migrator's input interpretation (which entries survive, in which order, with which span/hidden/size), not the v1 output shape. `gridColumn`/`gridRow` and `DEFAULT_DASHBOARD_LAYOUT` disappear from the contract; `panelIds` (13 ids) must stay the single panel list.

### D17 Pricing resolution
- `pricing.json` records `normalizeModelId`, credit multipliers (manifest and defaults) and per-token costs for 24 model spellings against the frozen inputs. `priceRow` (A1) must reproduce `multiplierManifest`, `request` (Copilot credits and credit-based cost) and the feed/bundled token costs. Claude fallback order is feed, then bundled list prices, then 0 (`claude-fable-9`: credits 1.5, cost 0); the credit multiplier is never used for Claude cost.

### D18 Layout recording replaced by the v1 -> v2 migrator's outputs (Stream D, applied)
- **What changed in `layout.json`.** The v1 INPUTS are unchanged (`test/golden/layoutCases.ts`: the stored-layout shapes that used to feed `normalizeLayout`, plus the legacy `dashboard.panels` blocks that fed `configPanelsToLayout`). The recording is now `migrateV1`'s output for each: `{version: 2, panels: [{id, x, y, w, h, hidden}]}` instead of the normalised v1 array. Recorded with the recorder's own helpers for the `layout` golden ONLY (`record.ts` rewrites every golden and needs DuckDB's sqlite extension); no other golden file changed.
- **Interpretation is preserved** (checked against the old recording for every case without `columns`): order of the surviving entries, unknown ids, `hidden` flags, span to `w` (clamped to 1..4), size tier to `h` (compact 7, normal 13, tall 21 rows), duplicates keep the first, malformed entries are dropped, missing default panels are appended with their default span/visibility.
- **Dropped from the recording**: the `columns` variants (the grid is a fixed four columns; `dashboard.columns` is gone), `layoutToConfigPanels` and the round trips (nothing writes config.json's layout any more), `DEFAULT_DASHBOARD_LAYOUT`/`DASHBOARD_PANELS` (replaced by `defaultLayout()` and `PANEL_IDS` in `domain/layout.ts`; `panelIds` still records the 13 ids).
- **New in the recording**: `x`/`y` from the packing rule (visible panels first-fit in array order, then hidden ones; see `domain/layout.ts`). The rule equals gridstack's `mode: 'top'` auto-placement; `test/unit/frontend/gridstackParity.test.ts` pins that against the real library. Added inputs pin first-fit gap filling, stacking of full-width panels and the hidden-after-visible rule. `gridColumnToSpan` and the legacy `configPanelsToLayout` (kept for stream B's one-time importer) are recorded as before, the latter now through the migrator.
- **Visible consequence**: every default panel is `normal` (13 rows, a 259 px chart body). The old CSS gave `mini` bodies 200 px and the heatmap 120 px at the same tier; those classes are gone, so those panels start taller until the user resizes them.

### D19 Alerts and restriction recording re-recorded on the flat stack (Stream C-wire, applied)
- **What changed.** `alerts*.json` (all six zones, same structure and script) is now produced by `AlertService` (flat built-in rules plus the flat rules `convertLegacyRules` makes from the same legacy rules, cooldowns in a Memento) feeding `RestrictionEngine` through `buildReconcileInput` (unfiltered snapshot, rules, alert history). Re-recorded with `test/golden/recordAlerts.ts` only; no other golden changed. The old recording is frozen as a table in `test/unit/alertsGolden.test.ts`, which asserts every remaining difference below instead of waving it through.
- **Toast text (D15, applied).** Every toast, built-in or rule, is the fixed `<metric> <op> <value> (now <current>)` (`budget.percentOfBudget >= 0.8 (now 0.82)`, `today.credits > 80 (now 95)`); the old built-in sentences (`Mallard: You've used 80% of ...`) and rule templates are gone. Compare which rule fired at which step, not text.
- **Same steps, same rules, except** the cooldown boundary (**D20**) and the velocity number (**D7**, applied: the built-in velocity toast at 23:00 reads `velocity.creditsPerHour >= 100 (now 101.10)` where the old one said "about 100"; at 22:40 only the rule-based velocity alert fires, as before).
- **D8 (applied).** The month rollover still re-fires the 80 % alert at 01:00 on 1 Feb, under a `YYYY-MM` key; `AlertService` keeps the cooldowns in globalState (`mallard.alerts.cooldowns`), pruned by each rule's own cooldown (`alertService.test.ts` reloads a service over the same Memento).
- **B6 (applied).** `restrict-velocity` (`velocity.creditsPerHour > 1`) now matches from 21:30, so the restriction is held by it at 21:30-22:45, 00:30-01:30 and 09:35 (the table is in `alertsGolden.test.ts`); `restrict-heavy-day` (23:00) and `restrict-over-budget` (23:30, snoozed) are unchanged because they are declared before it.
- **Importer-skipped rules (D15, applied).** `needs-signin` (`requiresAuth`) never fired in the old recording and still does not exist; `restrict-snoozed` (`snoozeUntil`) is reported by the importer ("it is snoozed until ...") instead of converted, so the restriction it held from 05:30 is gone.
- **Restriction reason.** `restriction.reasonMessage` is the rule's condition (`today.credits > 150`), not the old rule message (`Heavy day`) and not a text with the current value: a value that changed with every snapshot would re-open the popup and re-announce the banner each time. Compare `ruleId`, `active`, `isRestricted`, `firedAt`, `userOverrideUntil`.

### D20 Cooldown boundary of converted rules
- **Today (old recording):** the old rules language fired again at EXACTLY the cooldown (`sonnet-heavy`, 1 h, last at 22:30, fired again at 23:30), while the built-in alerts required strictly more.
- **After:** every flat rule is blocked while `elapsed <= cooldown`. The recording has no `sonnet-heavy` toast at 23:30. Nothing else moves.
- **Compare instead:** `alertsGolden.test.ts` removes exactly that toast from the old table; `flatAlertsFrozen.test.ts` uses gaps 137 ms off any round number so frozen legacy answers never sit on the boundary.

### D25 Friendly alert titles (applied)
- **Today (D15/D19 recording):** every toast was `<metric> <op> <value> (now <current>)` (`budget.percentOfBudget >= 0.8 (now 0.82)`) and a restriction's `reasonMessage` was the bare condition (`velocity.creditsPerHour > 1`).
- **After:** `alerts*.json` re-recorded (`test/golden/recordAlerts.ts` only). Built-in toasts are sentences (`You've used 82% of your monthly budget`, `Monthly budget exceeded (101%)`, `Daily credit alert: 60 credits used today (limit 50)`, `Spending fast: about 101 credits/hour (limit 100)`, `Branch 'feature/x' reached its credit cap (41 of 40)`); a rule's toast is `<title> — now <value>, alert when <op> <threshold>` with units, where the title is the rule's own `title` or the metric's label (the converted legacy rules have none: `Today's credits — now 95 credits, alert when > 80 credits`). `reasonMessage` is the label (or title) plus the condition, never the live value (`Credits per hour > 1 credit/hour`, `Monthly budget used >= 100%`, `Today's credits > 150 credits`).
- **Unchanged:** which rule fires at which step, the cooldowns, the restriction rule ids, `isRestricted` and every other golden. Compare rule ids, not text.

### A3a: the cutover (connectors, store, usage service, pricing and export on the node:sqlite stack) (applied)

The recordings below were re-recorded with `npx tsx test/golden/record.ts` after checking, per file and in
the zones compared, that the change is exactly the list here (`alerts*`, `layout` and `pricing` did not
change). The proof that nothing else moved is layered: (1) `events`, `stream-events` and `compaction` were
compared BY ID with the old recording (the list below is the complete set of differing ids and fields);
(2) `test/unit/golden/snapshotSourceParity.test.ts` and `compactionParity.test.ts` recompute every recorded
snapshot and compaction snapshot from the recorded `stored` rows with the pure engine (`buildSnapshotSource`,
which A1 proved equal to the OLD recordings for the OLD rows), so the new `snapshots` and `compaction` files
are the old ones plus exactly the changed rows; (3) `usage` is composed by the same `UsageService` code from
that data (its diffs were checked to be the msg_late tokens, the extra rows and nothing else).

| Recording | What changed, and why |
|---|---|
| `events` (`events`) | The rows as first seen: **+5 ids, -1 id**: `msg_old_late` (B2/D11), `mix-001` and `mix-002` (B3/D11), the two same-millisecond `gpt-4o` spans without a span id now keep both (**D24**: `...:1767870000000:gpt-4o` becomes `...:1767870000000:gpt-4o:6656` and `...:7002`); `map-007` has tokens 55/6 and the token cost 0.0001975 (B4/D11); `msg_b05` and `msg_m06` read `cacheCreationTokens: null` instead of 0 (**D22**). |
| `events` (`stored`) | **D2** applied (cache, cache-creation and thinking tokens are there for every row, equal to `events`); **D9** applied: `msg_late` has 400 completion tokens, cost 0.0087 and surface `agent` (a later line of the message called a tool); the same +5/-1 ids as `events`. |
| `events` (`passes`) | **D11**: `claude` backfill 73 to 72 (the complete last line without a newline, `msg_unterm`, waits for pass 2), live 6 to 8 (`msg_unterm` and `msg_old_late`); `copilot-otel` 62 to 63 (D24); `copilot-mixed` 0 to 2 and `empty` to `ok` (B3). |
| `snapshots.*`, `usage.*`, `branches` | The numbers of the extra rows and the 395 tokens of `msg_late`: e.g. `branches.main` 151.55 to 157.55 (+6 credits of `msg_old_late`, alpha/main). `read.path` is derived from the filter now (`cache` means the empty filter, i.e. all of history), because there is one read path. |
| `compaction.*` | **D3** (rolled rows carry cache, cache-creation and thinking tokens; costs equal the old ones to 1e-9), **D6** (counts are requests again: the snapshot counts are 166 instead of 149 stored rows), **D5** (zero-token days stay NULL instead of 0: `roll:2026-01-06:claude-sonnet-4.5:...`), and the rolled rows of the B2/B3/B7/B4 events (new `roll:2026-01-02:claude-sonnet-4-5-20250929:...` and `roll:2026-03-04:gpt-4o:...`; `roll:2026-01-08:gpt-4o:unattributed:inline:local` now sums both spans: 81/17 tokens, 0.66 credits; `roll:2026-03-03:gpt-4o:unattributed:inline:local` takes map-007's 55/6 tokens and token cost). **D4** did not occur: every merged Copilot row of the fixtures has a feed price. |
| `export` | **D12** applied. CSV and JSON come from `exportUsageData`: the columns of today plus `requests`, `cacheReadTokens`, `cacheCreationTokens`, `thinkingTokens` (D2); numbers print as JavaScript does (`15`, not `15.0`); `costByCategory` stays a JSON text in both formats; the JSON file is newline-delimited objects as before. 166 rows instead of 162 (the ids above). |
| `stream-events`, `stream-envelope` | **D13** applied. Every event is byte-identical to the old wire event for the ids both recordings have, EXCEPT `map-007` (B4), the two `cache_creation_tokens: 0` of `msg_b05` and `msg_m06` (**D22**) and the extra ids. The batch boundaries are the groups of new rows a connector pass hands to the exporter (**D23**): `eventCount` 73, 62, 8, 10, 6, 3 became 72, 63, 8, 2, 10, 8, 3 (`copilot-mixed` adds a batch of 2; the rest is D11 moving `msg_unterm` and adding `msg_old_late`). Envelope fields (`schema_version`, `instance_id`, `sent_at`, `tz_offset_minutes`) are equal. |

- **D22 Explicit zero cache counts are not distinguishable from "not reported".** The store has NOT NULL integer columns defaulting to 0; the harness shows 0 as `null` (as the recordings do) and the wire sends a cache or thinking count only when it is above 0. So only the two rows with an explicit `cache_creation_input_tokens: 0` differ (`msg_b05`, `msg_m06`). Compare instead: every other cache and thinking count equal.
- **D23 Wire batch boundaries.** Fresh rows are handed to the exporter in groups: whatever a connector pass stored, announced at the end of the pass (or earlier once 100 rows are waiting). The old recording grouped by connector pass too, so the boundaries only move where the contents moved. Compare instead: the flattened event list.
- **D24 B7 fixed for NDJSON.** A Copilot span without a span id keys its id on `<file key>:<ts>:<model>:<byte offset of its line>`; spans with an id keep `<file key>:<span id>`. Rows of a SQLite span database have no offset and would still collide without a span id (none in the fixtures; `span_id` is the primary key of the table Copilot writes).
- **Model ids are stored as logged** (`claude-sonnet-4-5-20250929`, `GPT-4o`): they are NOT run through `normalizeModelId` at ingest, because the wire event carries the model and the server groups by it; every price lookup normalises on its own. Normalising the stored id would change every `model` on the wire and every model filter value.
- **B1, B2, B3, B4, B5 and B7 are fixed** (D9, D11, D13, D24). B6 was fixed by C-wire (D19). B8 is partly fixed (D5/D6: counts and cache tokens survive compaction; branch and language still roll away) and B9 stays as it was (D14: `dims` are scoped to the range, with the 365-day default for filtered reads).

---

## U. Unspecified order normalised in the recordings

### U1 Tie order of ranked lists and the sankey list
`models`, `repos`, `languages` are `ORDER BY credits DESC` (ties arbitrary) and `sankey` has no `ORDER BY`, so DuckDB returns a different order from run to run (the first draft of these goldens flaked on it). The harness sorts ties by name and the sankey by model, surface before recording or feeding `UsageService`. A new implementation may order ties differently; the UI should not depend on it (a deterministic tie-break is an improvement).

---

## B. Bugs in today's behaviour that the recordings pin

None are fixed in Phase 1a. Where the new stack fixes one, the matching D entry says what to expect.

- **B1 Partial usage of a streamed message is permanent** when its later lines arrive in a later ingest pass (`msg_late`: stored as 5 output tokens, truly 400; surface stays `chat` although a later line has `tool_use`). Known gap; see D9.
- **B2 Late-flushed lines older than the watermark are skipped forever** (`msg_old_late`), contradicting the comment in `BaseFileConnector.ingestOnce` that moving the watermark to event time avoids it. See D11.
- **B3 One file mixing OTLP-array and map `attributes` yields no events.** DuckDB types the column `JSON`, the connector receives a string and `flattenOtelAttributes` returns `{}` (`otel-mixed.jsonl`: both spans dropped, connector status `empty`).
- **B4 Number-like strings among numeric token attributes are dropped.** In `otel-map.jsonl` the field is inferred as `JSON`, a string `"55"` arrives as `"\"55\""`, `num()` rejects it: `map-007` has null tokens and falls back to the credit cost 0.0132. (Mixed numeric and string values are normal for OTLP `intValue`.)
- **B5 `tz_offset_minutes` is computed from the real clock** (`-new Date().getTimezoneOffset()`), not from `sent_at`: around a DST change a batch can carry the wrong offset, and the value depends on when the process runs.
- **B6 Restriction rules on `velocity.*` never match**: `container.ts` calls `restriction.reconcile` without `history`. (Alert rules do get history.) Fixed in Stream C-wire, see D19.
- **B7 Copilot spans without a span id collide on `<file>:<ts>:<model>`**: the second same-millisecond, same-model span is silently dropped (`inline_completion` pair at 2026-01-08T11:00:00Z: tokens 40/8 kept, 41/9 lost).
- **B8 Compaction loses attribution detail and breaks counts**: rolled rows drop `branch` and `language`, `creditsByBranch` ignores credits that were rolled up, counts become row counts (D6), zero-token days store 0 instead of null, and the rollup assigns everything to hour 0 (D5).
- **B9 `dims` shrink with any non-range filter** because of the implicit 365-day range (D14): the model/repo/source dropdowns lose entries older than a year while a model filter is active.
- **B10 (fixed, D8/D19) Built-in budget alert keys use the month index only** (`budget-80-0`), which collides across years; masked today only by the 24 h pruning and in-memory cooldowns (D8).
- **B11 (fixed, D8/D19) Same-session cooldowns reset on reload**: a window reload re-fires every active built-in and rule alert (cooldowns are in memory only).
- **B13 (fixed after the cutover) The "cheapest equivalent" ghost bar in By Model was off by orders of magnitude.** It was `tokens x cheapest multiplier x price per credit`, which applies a per-request multiplier once per token: $507 beside a real cost of $0.25. The bar is now the model's own cost scaled by the cheapest-to-own multiplier (never above the real cost). Only `chartData.modelBreakdown.cheapestEquivalentCosts` changed in the recorded `usage` snapshots; `buildChartData` and `buildModelBreakdownData` lost their now-unused `pricePerCredit` parameter.
- **B12 (fixed) Claude `thinking` tokens are priced on top of `output_tokens`** — thinking is now clamped to the output and priced inside it, read from `output_tokens_details.thinking_tokens`; 1-hour cache writes are also priced at 2x input (`cacheCreation1hTokens`, schema v2). Original note: (`msg_m05`: 400 thinking at the output rate, 0.0183 total). If Anthropic's `output_tokens` already includes thinking, cost is overstated; the log format carries no `thinking_tokens` field today, so this only matters if a log writes both.

## Environment notes

- The Copilot span DB is read with `node:sqlite` (a read-only open); nothing is downloaded and the golden pipeline test no longer skips offline.
- Baseline of this branch: `npx c8 mocha` has one pre-existing failure unrelated to the goldens (`WebhookProtocol — send() outcome matrix: returns retryable on 5xx and retries up to retries times` times out at 10 s in this sandbox).
- The DuckDB benchmark (`test/bench/benchmark.ts`, `baseline.duckdb.json`) was deleted with the DuckDB stack; `bun run bench:sqlite` and `bun run bench:ndjson` are the benchmarks now (baselines in `test/bench/`).
