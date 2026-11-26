/* c8 ignore next */
/**
 * The streaming wire format: one payload per batch of freshly ingested
 * usage events. Extraction and labeling happen on-device when a log line is
 * read (connectors); pricing happens here, when the batch is built, with the
 * prices of that moment (rows are stored unpriced). The server receives
 * finished business-valuable records and only has to store them.
 *
 * This is schema v1 of the streaming protocol — the earlier state-snapshot
 * payloads were deleted with it, there is exactly one wire version.
 *
 * Repo, branch, and language are calculated on the edge and travel with
 * each event; the server only aggregates them. Credential-label attribution
 * (API key / cert CN / JWT claim) exists on the server alone. `instance_id`
 * is a one-way SHA-256 hash of VS Code's machineId; event ids embed only
 * hashed file keys and span/uuid fragments.
 */
import type { PricingSnapshot, RawEvent } from '../domain/contracts';
import { createPricer } from '../domain/pricing';
import type { PricedUsage, UsageCost } from '../domain/pricing';
import type { RepoAttribution, SourceKind } from '../domain/types';
import type { MetricSerializer } from './MetricExporter';
import { hashMachineId } from '../util/machineId';

/** One priced, labeled usage event — the unit of the stream. */
export interface StreamEvent {
  /** Client event id (hashed file key + span/uuid) — stable across re-sends, usable for dedup. */
  id: string;
  /** Unix epoch milliseconds of the usage itself (not of the send). */
  ts: number;
  /** Which connector produced the event (copilot='local', claude-code, ...). */
  connector: SourceKind;
  model: string;
  surface: string;
  credits: number;
  cost_usd: number;
  /** True when the cost is log-derived (credit multiplier) rather than exact token pricing. */
  estimated: boolean;
  prompt_tokens?: number;
  completion_tokens?: number;
  cache_creation_tokens?: number;
  cache_read_tokens?: number;
  thinking_tokens?: number;
  /** USD cost split per category (input/output/cache_read/cache_creation/thinking/tool). */
  cost_by_category?: Record<string, number>;
  /** Detected programming language (VS Code languageId) — heuristic, directional. */
  language?: string;
  /** Repo this usage is attributed to (git slug or folder name), when resolvable. */
  repo?: string;
  /** Git branch active at parse time, when resolvable. */
  branch?: string;
  /** How repo was determined: 'authoritative' (from the log) or 'heuristic'. */
  attribution?: RepoAttribution;
}

/** The wire payload: a batch of events from one ingest pass (chunked). */
export interface StreamBatch {
  /** Streaming-protocol version. This is v1; there are no other versions. */
  schema_version: 1;
  /** One-way SHA-256 hash of VS Code's machineId. Stable per install, not reversible. */
  instance_id: string;
  /** Unix epoch milliseconds when the batch was sent. */
  sent_at: number;
  /** Client UTC offset in minutes at send time. */
  tz_offset_minutes: number;
  events: StreamEvent[];
}

/** Cap events per payload so a full-history backfill streams as many small
 *  batches instead of one payload that blows the server's 64 KB body limit. */
export const STREAM_BATCH_MAX_EVENTS = 100;

/**
 * The wire event of a stored row, priced with `pricing` (pass `price`, a pricer
 * built once with {@link createPricer}, when converting many rows).
 * Token fields appear only when the row has something to say: prompt and
 * completion tokens when reported (a known 0 is sent), thinking tokens when
 * above 0, and the two cache counts together when either is above 0 (Claude
 * Code reports them as a pair).
 */
export function toStreamEvent(
  e: RawEvent,
  pricing: PricingSnapshot,
  price: (u: PricedUsage) => UsageCost = createPricer(pricing),
): StreamEvent {
  const cost = price(e);
  const cache = e.cacheReadTokens > 0 || e.cacheCreationTokens > 0;
  return {
    id: e.id,
    ts: e.ts,
    connector: e.source,
    model: e.modelId,
    surface: e.surface,
    credits: cost.credits,
    cost_usd: cost.cost,
    estimated: true,
    ...(e.promptTokens !== null ? { prompt_tokens: e.promptTokens } : {}),
    ...(e.completionTokens !== null ? { completion_tokens: e.completionTokens } : {}),
    ...(cache ? { cache_creation_tokens: e.cacheCreationTokens, cache_read_tokens: e.cacheReadTokens } : {}),
    ...(e.thinkingTokens > 0 ? { thinking_tokens: e.thinkingTokens } : {}),
    ...(cost.costByCategory !== undefined ? { cost_by_category: { ...cost.costByCategory } as Record<string, number> } : {}),
    ...(e.language !== null ? { language: e.language } : {}),
    ...(e.repo !== null ? { repo: e.repo } : {}),
    ...(e.branch !== null ? { branch: e.branch } : {}),
    ...(e.attribution !== null ? { attribution: e.attribution } : {}),
  };
}

/** A batch of stored rows as the server receives it, priced with `pricing` now. */
export function buildStreamBatch(events: readonly RawEvent[], pricing: PricingSnapshot): StreamBatch {
  const price = createPricer(pricing);
  const sentAt = Date.now();
  return {
    schema_version: 1,
    instance_id: hashMachineId(),
    sent_at: sentAt,
    // The offset in force when the batch is sent, not whenever the process reads the clock again.
    tz_offset_minutes: -new Date(sentAt).getTimezoneOffset(),
    events: events.map((e) => toStreamEvent(e, pricing, price)),
  };
}

/** Split a batch of events into wire-sized chunks, oldest first. */
export function chunkEvents<T extends { ts: number }>(
  events: readonly T[],
  size = STREAM_BATCH_MAX_EVENTS,
): T[][] {
  const sorted = [...events].sort((a, b) => a.ts - b.ts);
  const out: T[][] = [];
  for (let i = 0; i < sorted.length; i += size) out.push(sorted.slice(i, i + size));
  return out;
}

export class StreamBatchSerializer implements MetricSerializer {
  readonly topic = 'events';

  serialize(batch: StreamBatch): Record<string, unknown> {
    return batch as unknown as Record<string, unknown>;
  }
}
