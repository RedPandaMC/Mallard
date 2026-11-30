# Pricing Reference

Mallard prices every event when it is read, from two independent inputs. Neither needs an API key, an account or a login.

## Credit multipliers (Copilot)

GitHub publishes no machine-readable table of premium-request multipliers, so this project maintains it in `media/pricing-manifest.json`. The extension uses the first of: the copy at `mallard.pricingManifestUrl` (the project's `main` branch by default, checked daily), a cached copy younger than 24 hours, and the manifest bundled in the extension. A bundled manifest that is newer than a downloaded one always wins, so an old CDN copy cannot downgrade a new release.

## Per-token prices (Claude Code and exact costs)

Exact costs for Claude Code (and any model with a published token price) come from a sheet of USD per token, one entry per model: `input`, `output`, and where the model has them `cacheRead`, `cacheWrite` and `thinking`. Only the model families Mallard tracks are kept (Claude, GPT, o-series, Gemini, Llama, Mistral, Raptor, MAI-Code).

Claude cache writes come in two lifetimes: the default 5-minute write is billed at 1.25x the input price (`cacheWrite`), the 1-hour write at 2x the input price. Mallard reads the split from `cache_creation` in the Claude Code log and stores the 1-hour part as `cacheCreation1hTokens`; logs without the split price every write at the 5-minute rate. Thinking tokens are part of the output tokens, so they are priced at the output rate (or the `thinking` price where a model has one) and never added on top.

### Where the prices come from

Two **keyless public sources**, tried in this order:

1. **OpenRouter**, `https://openrouter.ai/api/v1/models` (primary).
2. **LiteLLM**, the community `model_prices_and_context_window.json` on `raw.githubusercontent.com` (fallback when OpenRouter is down or lists too few models).

Both are plain HTTPS GETs that need no API key, which is also why a CI job can read them. Responses are size-capped (16 MB), time-limited and HTTPS-only; they are parsed as data and never executed.

### Which sheet Mallard uses

From highest priority to lowest, the first one that exists wins, and a whole sheet replaces the one below it:

| Layer | Where | Age limit |
| --- | --- | --- |
| 1. Live fetch | OpenRouter, else LiteLLM, daily | n/a |
| 2. Fresh cache | `token-prices.json` in Mallard's storage folder | under 24 hours (no fetch is made) |
| 3. Stale cache | the same file | up to 30 days (used while a refresh is pending or fails) |
| 4. Bundled snapshot | `media/token-prices.json`, shipped in the extension | refreshed weekly by CI |
| 5. Compiled-in list prices | `CLAUDE_FALLBACK_TOKEN_PRICES`, Anthropic list prices | for any model the sheet in use does not list |

The extension prices costs the moment it has a sheet and reprices your history whenever the content of the sheet changes (a re-fetched identical sheet changes nothing).

### Offline behaviour

With no network Mallard still has per-token prices: the stale cache while it is under 30 days old, otherwise the snapshot bundled in the extension, which is never older than the release (and than the last weekly refresh merged before it). A fresh install with no network therefore prices Claude Code from the bundled snapshot, not from credit-multiplier estimates. Models missing from every sheet fall back to the compiled-in list prices.

## The bundled snapshot and its refresh job

`media/token-prices.json` is `{ "generatedAt", "source", "prices" }`: `source` is `openrouter` or `litellm`, `generatedAt` moves only when a price changed, and the models and fields are sorted so a refresh that finds nothing new leaves no diff.

`bun run prices:refresh` rebuilds it with the same parsers the extension runs (see `scripts/refresh-prices.mjs`):

| Option | Effect |
| --- | --- |
| `--force` | Allow a price to move by more than 10x. |
| `--min-models <n>` | Fewest models that may be parsed (default 20). |
| `--dry-run` | Fetch and check, write nothing. |
| `--out <file>` | Write somewhere else. |

It refuses, exits non-zero and leaves the file alone when fewer than 20 models parse, a price is not a finite positive number, or a price changed by more than 10x against the committed snapshot (a guard against a broken upstream). Behind a proxy set `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY`.

The `Refresh token prices` workflow (`.github/workflows/pricing-refresh.yml`) runs it weekly and on demand. When `media/token-prices.json` changed it force-pushes the file to the branch `chore/refresh-token-prices` and opens (or updates) a single pull request; it never pushes to `main`, uses only the default `GITHUB_TOKEN` (contents and pull-requests write) and no secret. It needs the repository setting **Allow GitHub Actions to create and approve pull requests**, and because a pull request opened with that token does not start other workflows, close and reopen it to run CI before merging.
