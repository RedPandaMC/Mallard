#!/usr/bin/env node
/**
 * Refresh the committed per-token price snapshot, `media/token-prices.json`.
 *
 *   bun run prices:refresh [-- --force] [--min-models 20] [--out media/token-prices.json] [--dry-run]
 *
 * Fetches the keyless public sources (OpenRouter's models API, then LiteLLM's
 * price sheet; no API key, no account) with the extension's bounded fetcher (an
 * idle and an overall timeout, a 16 MB size cap, https-only redirects), parses
 * them with the very parsers the extension runs, and writes
 * `{generatedAt, source, prices}`: sorted ids, fixed field order, and
 * `generatedAt` only moves when a price did, so an unchanged sheet leaves no diff.
 *
 * It refuses (exit 1, file untouched) when fewer than `--min-models` models
 * parse, a price is not a finite positive number, or a price moved by more than
 * 10x since the committed snapshot; `--force` allows the last. Run through tsx
 * (the `prices:refresh` script does) because it imports the TypeScript sources.
 *
 * Behind a proxy set `NODE_USE_ENV_PROXY=1` (Node 22.21+) and `HTTPS_PROXY`.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fetchJson } from '../src/extension-backend/pricing/httpJson.ts';
import {
  DEFAULT_MIN_MODELS,
  PRICE_FEED_MAX_BYTES,
  parseTokenPriceSnapshot,
  refreshTokenPriceSnapshot,
  serializeSnapshot,
} from '../src/extension-backend/pricing/tokenPriceSnapshot.ts';

const { values } = parseArgs({
  options: {
    force: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    'min-models': { type: 'string', default: String(DEFAULT_MIN_MODELS) },
    out: { type: 'string', default: fileURLToPath(new URL('../media/token-prices.json', import.meta.url)) },
  },
  allowPositionals: false,
});

const minModels = Number(values['min-models']);
if (!Number.isInteger(minModels) || minModels < 1) {
  console.error(`--min-models must be a positive integer, got "${values['min-models']}"`);
  process.exit(1);
}

async function readPrevious(file) {
  try {
    return parseTokenPriceSnapshot(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return null; // no snapshot yet, or an unreadable one: start fresh
  }
}

try {
  const previous = await readPrevious(values.out);
  const { snapshot, changed } = await refreshTokenPriceSnapshot({
    fetchJson: (url) => fetchJson(url, { maxBytes: PRICE_FEED_MAX_BYTES }),
    previous,
    minModels,
    force: values.force,
    log: (line) => console.log(line),
  });
  if (!changed) {
    console.log(`unchanged: ${Object.keys(snapshot.prices).length} models, ${values.out} left as it is`);
  } else if (values['dry-run']) {
    console.log(`dry run: would write ${Object.keys(snapshot.prices).length} models from ${snapshot.source}`);
  } else {
    await writeFile(values.out, serializeSnapshot(snapshot), 'utf8');
    console.log(`wrote ${Object.keys(snapshot.prices).length} models from ${snapshot.source} to ${values.out}`);
  }
} catch (err) {
  console.error(`prices:refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
