/**
 * Reads the dashboard's `SnapshotSourceData` from the event store: SQL
 * pre-aggregation (`aggregateRange`, 7-day windows with a yield between them)
 * priced at read time with the current {@link PricingSnapshot}
 * (`buildSnapshotSource`). It replaces `EventReader`'s snapshot paths.
 *
 * Memo: the last read is kept under a key of everything that can change its
 * result, so a recompute that finds nothing new (the refresh timer, a config
 * change that does not touch the data) costs no query:
 *
 *   (store data version, local day, pricing version, filter)
 *
 * The data version is captured BEFORE the read. A write (this window's or
 * another window's) that lands while the query is running therefore bumps the
 * version past the key the result is stored under, and the next read misses
 * instead of serving the older data as current.
 */
import type { IUsageStore, PricingSnapshot } from '../domain/contracts';
import { createPricer, resolveMultiplier } from '../domain/pricing';
import { buildSnapshotSource } from '../domain/snapshotSource';
import type { SnapshotSourceData } from '../domain/snapshotSource';
import type { RecordFilter } from '../store/EventRepository';
import { startOf } from '../util/time';

/** What `UsageService` reads: the snapshot for a resolved filter, and the branch-cap alert's input. */
export interface ISnapshotReader {
  /**
   * `filter` is the resolved dashboard filter. An empty one means all history,
   * whatever `now` is; a filter with a range reads that range (the 365-day
   * default of a filtered read without one is the caller's job: it is part of
   * the filter).
   */
  read(filter: RecordFilter, now: number): Promise<SnapshotSourceData>;
  /** Credits of every request on `branch`: requests per model times the model's multiplier. */
  creditsByBranch(branch: string): Promise<number>;
  /**
   * Credits of the requests made in the last `windowMs`, by their own timestamps (to the store's 15-minute
   * buckets), and the span those buckets cover. A rate from this does not move when old logs are imported.
   * `undefined` when the reader cannot tell; callers then estimate the rate from refresh history.
   */
  recentCredits(windowMs: number, now: number): Promise<{ credits: number; spanMs: number } | undefined>;
}

export interface SnapshotReaderStore {
  aggregateRange: IUsageStore['aggregateRange'];
  timeBounds: IUsageStore['timeBounds'];
  requestsByModelForBranch: IUsageStore['requestsByModelForBranch'];
  dataVersion: IUsageStore['dataVersion'];
}

export interface SnapshotReaderPricing {
  snapshot(): PricingSnapshot;
}

/** True when the filter narrows the read by anything but the time range. */
function hasNonRangeClauses(f: RecordFilter): boolean {
  return Boolean(f.models?.length || f.surfaces?.length || f.repos?.length || f.branches?.length || f.sources?.length);
}

/** The part of a filter that shapes a read, in a canonical text form (array order does not matter). */
export function filterKey(f: RecordFilter): string {
  const list = (v: readonly string[] | undefined): string[] => [...(v ?? [])].sort();
  return JSON.stringify([
    f.range ? [f.range.start, f.range.end] : null,
    list(f.models), list(f.surfaces), list(f.repos), list(f.branches), list(f.sources),
  ]);
}

/** The store groups usage into 15-minute UTC buckets. */
const BUCKET_MS = 15 * 60_000;

export class SnapshotReader implements ISnapshotReader {
  private memo: { key: string; data: SnapshotSourceData } | undefined;

  constructor(
    private readonly store: SnapshotReaderStore,
    private readonly pricing: SnapshotReaderPricing,
  ) {}

  async read(filter: RecordFilter, now: number): Promise<SnapshotSourceData> {
    const pricing = this.pricing.snapshot();
    const key = `${this.store.dataVersion()}|${startOf(now, 'day')}|${pricing.version}|${filterKey(filter)}`;
    if (this.memo?.key === key) return this.memo.data;

    // The read covers the filter's range, or all of history, clipped to what the store holds (the
    // store reads in 7-day windows, so an open or huge range must not become thousands of them).
    const bounds = await this.store.timeBounds();
    const range = bounds === null
      ? undefined
      : { fromMs: Math.max(bounds.minTs, filter.range?.start ?? -Infinity), toMs: Math.min(bounds.maxTs + 1, filter.range?.end ?? Infinity) };
    const groups = range ? await this.store.aggregateRange(filter, range) : [];
    // `dims` ignore every filter but the range, so the dropdowns keep offering what the others hide.
    const dimGroups = range && hasNonRangeClauses(filter)
      ? await this.store.aggregateRange(filter.range ? { range: filter.range } : {}, range)
      : undefined;
    const data = buildSnapshotSource({ groups, ...(dimGroups ? { dimGroups } : {}) }, now, pricing);

    this.memo = { key, data };
    return data;
  }

  async recentCredits(windowMs: number, now: number): Promise<{ credits: number; spanMs: number }> {
    const fromMs = Math.floor((now - windowMs) / BUCKET_MS) * BUCKET_MS;
    const groups = await this.store.aggregateRange({}, { fromMs, toMs: now + 1 });
    const price = createPricer(this.pricing.snapshot());
    return { credits: groups.reduce((sum, g) => sum + price(g).credits, 0), spanMs: now - fromMs };
  }

  async creditsByBranch(branch: string): Promise<number> {
    const { manifest } = this.pricing.snapshot();
    const rows = await this.store.requestsByModelForBranch(branch);
    return rows.reduce((sum, r) => sum + resolveMultiplier(r.modelId, undefined, manifest) * r.requests, 0);
  }
}
