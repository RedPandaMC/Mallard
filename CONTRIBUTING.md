# Contributing to Mallard

Mallard is a VS Code extension (TypeScript) with an optional self-hosted server (Python/FastAPI). This guide covers the toolchain and per-area test commands.

## Prerequisites

- **Node.js 22.15 or newer** (required for mocha/c8/tsx, since `bun` alone cannot run the test hooks, and for `node:sqlite`, which the store uses)
- **Bun** (package manager and script runner)
- **Python 3.12+** with `uv` (for the server)

## Setup

```bash
bun install
uv pip install -e ".[dev]"   # server dev deps
```

## Extension (TypeScript)

```bash
bun run check-types    # tsc --noEmit for both host and webview tsconfigs
bun run lint           # eslint
bun run test:unit      # mocha unit tests (pure logic)
bun run test:coverage  # c8 mocha — enforces 100% statements + lines (check-coverage: true)
bun run test           # real vscode-test integration tests (Electron)
bun run pretest        # compile-tests + compile + check-types + lint (runs before test)
bun run test:webview   # Playwright smoke test of the built dashboard in Chromium
bun run bench:sqlite   # store and snapshot-read benchmarks (not run in CI); bench:ndjson for the log tailer
```

### Coverage gate

`.c8rc.json` sets `check-coverage: true` with these minimums: 100% statements, 100% lines, 98% functions and 92% branches. The gate runs in CI via `bun run test:coverage`. Two files are excluded, `extension.ts` and `container.ts`, which the real vscode-test integration suite covers; the logic they call lives in `wiring/` and is unit-tested.

If you add a new source file, it must have tests. If a branch is genuinely untestable (defensive catch, TypeScript exhaustiveness check, 24h timer callback), use a targeted `/* c8 ignore next N */` pragma with a comment explaining why.

### Frontend tests

Frontend tests use jsdom + an echarts stub (`test/unit/setup/jsdom.cjs`). The stub intercepts echarts module resolution so chart `setOption` calls capture options instead of rendering pixels. Tooltip/label formatters are auto-invoked with mock params for coverage.

### Settings/commands docs sync

`docs/reference/settings.md` is generated from the settings table in `src/extension-backend/config/settings.ts`. After you add or change a setting, run `bun run docs:settings` and commit the result; `bun run docs:settings:check` and `test/unit/docs/settingsDocs.test.ts` fail when the page is out of date, and `test/unit/app/settingsManifest.test.ts` checks the table against `contributes.configuration` in `package.json`, so change both together. `docs/reference/commands.md` is written by hand: when you add or rename a command, add its section there.

## Server (Python)

```bash
pytest -v                                      # all server tests
pytest --cov=server --cov-report=term-missing  # with coverage
pytest src/server/tests/fuzz/ -v               # property-based fuzz tests
```

## Docs

```bash
bun run docs:build     # build the VitePress site
bun run docs:dev       # preview locally
```

Docs live in `docs/`; the site configuration, navigation and footer are in `docs/.vitepress/config.mts`.
