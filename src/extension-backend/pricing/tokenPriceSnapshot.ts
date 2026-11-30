/**
 * Per-token price feeds, parsed and snapshotted. Pure: no vscode, no I/O of its
 * own (the HTTP fetch is injected), so the extension and
 * `scripts/refresh-prices.mjs` share exactly one set of parsers and rules.
 *
 * Two keyless public sources, no API key needed by either:
 *
 *   OpenRouter   https://openrouter.ai/api/v1/models         (primary)
 *   LiteLLM      raw.githubusercontent.com/BerriAI/litellm/.../model_prices_and_context_window.json
 *
 * The committed snapshot `media/token-prices.json` is `{generatedAt, source,
 * prices}` with the same model filter as the runtime feed. It ships in the VSIX
 * as the baseline layer under the on-disk cache and the live fetch.
 *
 * Writing a snapshot is guarded against a bad upstream (see {@link checkGuards}):
 * too few models, a non-finite or non-positive price, or a price that moved by
 * more than 10x since the previous snapshot is refused (the 10x guard only with
 * `force: false`). When the prices did not change the previous snapshot is kept
 * as it is, `generatedAt` included, so a refresh that finds nothing new produces
 * no diff.
 */
import type { ModelTokenPrice, TokenPrices } from '../domain/pricing';

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
export const LITELLM_PRICES_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

/** Model families Mallard can encounter in Copilot/Claude Code logs. */
const RELEVANT_MODEL_RE = /claude|gpt|gemini|^o\d|llama|mistral|raptor|mai-code/;

/** Response size cap for the feeds: LiteLLM's sheet is already about 5 MB and grows, so the generic 5 MB cap of `fetchJson` is too tight. */
export const PRICE_FEED_MAX_BYTES = 16 * 1024 * 1024;

/** A refresh that parses fewer models than this is treated as a broken feed. */
export const DEFAULT_MIN_MODELS = 20;
/** A price that moves by more than this factor (either way) needs `force`. */
export const MAX_PRICE_CHANGE_FACTOR = 10;

const PRICE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'thinking'] as const;

// ── Parsers ──────────────────────────────────────────────────────────────────

/** Strip the provider prefix OpenRouter uses ("anthropic/claude-…"). */
function stripProviderPrefix(id: string): string {
  const slash = id.lastIndexOf('/');
  return (slash >= 0 ? id.slice(slash + 1) : id).toLowerCase();
}

function positiveNum(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Parse OpenRouter GET /api/v1/models into a TokenPrices map (USD/token). */
export function parseOpenRouterModels(payload: unknown): TokenPrices {
  const out: TokenPrices = {};
  const data = (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) return out;
  for (const item of data) {
    const m = item as { id?: unknown; pricing?: Record<string, unknown> };
    if (typeof m.id !== 'string' || !m.pricing) continue;
    const id = stripProviderPrefix(m.id);
    if (!RELEVANT_MODEL_RE.test(id)) continue;
    const input = positiveNum(m.pricing['prompt']);
    const output = positiveNum(m.pricing['completion']);
    if (input === undefined || output === undefined) continue;
    const price: ModelTokenPrice = { input, output };
    const cacheRead = positiveNum(m.pricing['input_cache_read']);
    const cacheWrite = positiveNum(m.pricing['input_cache_write']);
    const thinking = positiveNum(m.pricing['internal_reasoning']);
    if (cacheRead !== undefined) price.cacheRead = cacheRead;
    if (cacheWrite !== undefined) price.cacheWrite = cacheWrite;
    if (thinking !== undefined) price.thinking = thinking;
    out[id] = price;
  }
  return out;
}

/** Parse LiteLLM's model_prices_and_context_window.json into a TokenPrices map. */
export function parseLiteLlmPrices(payload: unknown): TokenPrices {
  const out: TokenPrices = {};
  if (!payload || typeof payload !== 'object') return out;
  for (const [rawId, entry] of Object.entries(payload as Record<string, unknown>)) {
    const e = entry as Record<string, unknown>;
    const id = stripProviderPrefix(rawId);
    if (!RELEVANT_MODEL_RE.test(id)) continue;
    const input = positiveNum(e['input_cost_per_token']);
    const output = positiveNum(e['output_cost_per_token']);
    if (input === undefined || output === undefined) continue;
    const price: ModelTokenPrice = { input, output };
    const cacheRead = positiveNum(e['cache_read_input_token_cost']);
    const cacheWrite = positiveNum(e['cache_creation_input_token_cost']);
    const thinking = positiveNum(e['output_cost_per_reasoning_token']);
    if (cacheRead !== undefined) price.cacheRead = cacheRead;
    if (cacheWrite !== undefined) price.cacheWrite = cacheWrite;
    if (thinking !== undefined) price.thinking = thinking;
    // LiteLLM lists the same model under several provider aliases; first one wins.
    if (!(id in out)) out[id] = price;
  }
  return out;
}

/** A usable price entry: input and output are finite and positive (what pricing a request needs). */
export function isValidTokenPrice(p: unknown): p is ModelTokenPrice {
  if (!p || typeof p !== 'object') return false;
  const r = p as Record<string, unknown>;
  return ['input', 'output'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]) && (r[k] as number) > 0);
}

// ── Snapshot ─────────────────────────────────────────────────────────────────

/** The committed `media/token-prices.json`. */
export interface TokenPriceSnapshot {
  /** ISO time the prices last changed. */
  generatedAt: string;
  /** Where the prices came from: `openrouter`, `litellm`, or `fixture-seed` for the hand-built first snapshot. */
  source: string;
  prices: TokenPrices;
}

/** The prices with sorted model ids and a fixed field order, so equal content serialises identically. */
export function canonicalPrices(prices: TokenPrices): TokenPrices {
  const out: TokenPrices = {};
  for (const id of Object.keys(prices).sort()) {
    const price = prices[id]!;
    const entry: Record<string, number> = {};
    for (const field of PRICE_FIELDS) {
      const value = price[field];
      if (value !== undefined) entry[field] = value;
    }
    out[id] = entry as unknown as ModelTokenPrice;
  }
  return out;
}

/** The snapshot as the text of the file: two-space JSON, canonical order, trailing newline. */
export function serializeSnapshot(snapshot: TokenPriceSnapshot): string {
  const { generatedAt, source, prices } = snapshot;
  return `${JSON.stringify({ generatedAt, source, prices: canonicalPrices(prices) }, null, 2)}\n`;
}

/**
 * Read a snapshot (or the on-disk shape of one): entries without a valid
 * input and output price are dropped. Null when it is not a snapshot at all or
 * nothing in it is usable.
 */
export function parseTokenPriceSnapshot(raw: unknown): TokenPriceSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { generatedAt?: unknown; source?: unknown; prices?: unknown };
  if (typeof r.generatedAt !== 'string' || typeof r.source !== 'string') return null;
  if (!r.prices || typeof r.prices !== 'object' || Array.isArray(r.prices)) return null;
  const prices: TokenPrices = {};
  for (const [id, price] of Object.entries(r.prices)) {
    if (isValidTokenPrice(price)) prices[id] = price;
  }
  return Object.keys(prices).length > 0 ? { generatedAt: r.generatedAt, source: r.source, prices } : null;
}

// ── Guards ───────────────────────────────────────────────────────────────────

export interface GuardOptions {
  /** Fewest models a refresh may parse. Default {@link DEFAULT_MIN_MODELS}. */
  minModels?: number;
  /** Allow a price to change by more than 10x. */
  force?: boolean;
}

const finitePositive = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Every reason the new prices must not replace the previous snapshot (empty means they may). */
export function checkGuards(next: TokenPrices, previous: TokenPrices | undefined, opts: GuardOptions = {}): string[] {
  const problems: string[] = [];
  const minModels = opts.minModels ?? DEFAULT_MIN_MODELS;
  const ids = Object.keys(next);
  if (ids.length < minModels) problems.push(`only ${ids.length} models parsed (need at least ${minModels})`);

  for (const id of ids) {
    const price = next[id] as unknown as Record<string, unknown>;
    for (const field of PRICE_FIELDS) {
      const value = price[field];
      const required = field === 'input' || field === 'output';
      if (required ? !finitePositive(value) : value !== undefined && !finitePositive(value)) {
        problems.push(`${id}.${field} is not a finite positive number (${String(value)})`);
      }
    }
  }

  if (previous && !opts.force) {
    const jumps: string[] = [];
    for (const id of ids) {
      const before = previous[id] as unknown as Record<string, number | undefined> | undefined;
      if (!before) continue;
      const after = next[id] as unknown as Record<string, number | undefined>;
      for (const field of PRICE_FIELDS) {
        const a = before[field];
        const b = after[field];
        if (a === undefined || b === undefined) continue;
        if (Math.max(a, b) / Math.min(a, b) > MAX_PRICE_CHANGE_FACTOR) jumps.push(`${id}.${field} ${a} -> ${b}`);
      }
    }
    if (jumps.length > 0) {
      const shown = jumps.slice(0, 5).join(', ');
      problems.push(`${jumps.length} price(s) changed by more than ${MAX_PRICE_CHANGE_FACTOR}x (${shown}${jumps.length > 5 ? ', ...' : ''}); rerun with --force if that is real`);
    }
  }
  return problems;
}

// ── Refresh ──────────────────────────────────────────────────────────────────

export interface RefreshOptions extends GuardOptions {
  /** Bounded GET returning parsed JSON (the extension's `fetchJson`). */
  fetchJson: (url: string) => Promise<unknown>;
  /** The snapshot currently committed, if any. */
  previous?: TokenPriceSnapshot | null;
  /** Wall clock; stamps `generatedAt` when the prices changed. */
  now?: () => Date;
  /** Progress lines (which source, why one was skipped). */
  log?: (line: string) => void;
}

export interface RefreshResult {
  snapshot: TokenPriceSnapshot;
  /** False when the prices equal the previous snapshot's (which is then returned as it was). */
  changed: boolean;
}

const SOURCES = [
  { name: 'openrouter', url: OPENROUTER_MODELS_URL, parse: parseOpenRouterModels },
  { name: 'litellm', url: LITELLM_PRICES_URL, parse: parseLiteLlmPrices },
] as const;

function sameContent(a: TokenPrices, b: TokenPrices): boolean {
  return JSON.stringify(canonicalPrices(a)) === JSON.stringify(canonicalPrices(b));
}

/**
 * Fetch the keyless sources in order (OpenRouter, then LiteLLM when OpenRouter
 * fails or yields too few models), guard the result against the previous
 * snapshot and return the snapshot to commit. Throws when no source gives a
 * usable sheet or the guards refuse it.
 */
export async function refreshTokenPriceSnapshot(opts: RefreshOptions): Promise<RefreshResult> {
  const log = opts.log ?? ((): void => undefined);
  const minModels = opts.minModels ?? DEFAULT_MIN_MODELS;
  const failures: string[] = [];

  for (const source of SOURCES) {
    let prices: TokenPrices;
    try {
      prices = source.parse(await opts.fetchJson(source.url));
    } catch (err) {
      failures.push(`${source.name}: ${err instanceof Error ? err.message : String(err)}`);
      log(`${source.name} failed: ${failures[failures.length - 1]}`);
      continue;
    }
    const count = Object.keys(prices).length;
    if (count < minModels) {
      failures.push(`${source.name}: only ${count} models parsed (need at least ${minModels})`);
      log(`${source.name} skipped: ${failures[failures.length - 1]}`);
      continue;
    }

    const problems = checkGuards(prices, opts.previous?.prices, opts);
    if (problems.length > 0) throw new Error(`${source.name} prices refused: ${problems.join('; ')}`);
    log(`${source.name}: ${count} models`);

    if (opts.previous && sameContent(opts.previous.prices, prices)) return { snapshot: opts.previous, changed: false };
    const generatedAt = (opts.now ?? ((): Date => new Date()))().toISOString();
    return { snapshot: { generatedAt, source: source.name, prices: canonicalPrices(prices) }, changed: true };
  }
  throw new Error(`no price source gave a usable sheet (${failures.join('; ')})`);
}
