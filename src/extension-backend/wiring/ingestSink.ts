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
  /**
   * A connector finished a pass that handed rows to the store (new or already known: another window may have
   * stored them first). The dashboard recomputes on this, so it follows live usage instead of the refresh timer.
   */
  onPass?: () => void;
}

/** Fresh rows collected before they are handed to the tap (the export's own batch size). */
export const FRESH_GROUP_ROWS = 100;

export function createIngestSink(
  store: Pick<IUsageStore, 'insert' | 'listIngestState' | 'setIngestState'>,
  tap: InsertTap,
  logger: Logger = defaultLogger,
): IngestSink {
  let pending: RawEvent[] = [];
  let rowsThisPass = false;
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
      if (events.length > 0) rowsThisPass = true;
      const result = await store.insert(events);
      pending.push(...result.fresh);
      if (pending.length >= FRESH_GROUP_ROWS) emit();
      return result;
    },
    flush: () => {
      emit();
      if (!rowsThisPass) return;
      rowsThisPass = false;
      try {
        tap.onPass?.();
      } catch (err) {
        logger.warn('ingest', 'the pass listener failed', err);
      }
    },
    listIngestState: () => store.listIngestState(),
    setIngestState: (state) => store.setIngestState(state),
  };
}
