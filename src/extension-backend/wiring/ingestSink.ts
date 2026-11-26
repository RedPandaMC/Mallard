/**
 * What the connectors get instead of the store: it inserts, remembers how far
 * each file was read, and tells the metric export which rows were NEW. The
 * export is a listener on the {@link InsertTap}, set after the store is wired,
 * so connectors never know about it.
 *
 * New rows are handed over in groups, not per `insert`: a first read of a
 * hundred session files would otherwise export a hundred tiny batches. A group
 * is emitted once it holds {@link FRESH_GROUP_ROWS} rows and when a connector
 * finishes a pass (`flush`).
 */
import type { RawEvent, IUsageStore } from '../domain/contracts';
import type { IngestSink } from '../ingest/BaseFileConnector';
import { defaultLogger, Logger } from '../util/logger';

/** Receives the rows ingest stored for the first time (updates of a known row are not "fresh"). */
export interface InsertTap {
  onFresh?: (events: RawEvent[]) => void;
}

/** Fresh rows collected before they are handed to the tap (the export's own batch size). */
export const FRESH_GROUP_ROWS = 100;

export function createIngestSink(
  store: Pick<IUsageStore, 'insert' | 'listIngestState' | 'setIngestState'>,
  tap: InsertTap,
  logger: Logger = defaultLogger,
): IngestSink {
  let pending: RawEvent[] = [];
  const emit = (): void => {
    if (pending.length === 0) return;
    const rows = pending;
    pending = [];
    try {
      tap.onFresh?.(rows);
    } catch (err) {
      // The export is best effort; it must never fail an ingest.
      logger.warn('ingest', 'the fresh-row listener failed', err);
    }
  };
  return {
    insert: async (events) => {
      const result = await store.insert(events);
      pending.push(...result.fresh);
      if (pending.length >= FRESH_GROUP_ROWS) emit();
      return result;
    },
    flush: emit,
    listIngestState: () => store.listIngestState(),
    setIngestState: (state) => store.setIngestState(state),
  };
}
