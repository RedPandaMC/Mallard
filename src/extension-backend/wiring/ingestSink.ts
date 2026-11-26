/**
 * What the connectors get instead of the store: it inserts, remembers how far
 * each file was read, and tells the metric export which rows were NEW. The
 * export is a listener on the {@link InsertTap}, set after the store is wired,
 * so connectors never know about it.
 */
import type { RawEvent, IUsageStore } from '../domain/contracts';
import type { IngestSink } from '../ingest/BaseFileConnector';
import { defaultLogger, Logger } from '../util/logger';

/** Receives the rows each `insert` stored for the first time (updates of a known row are not "fresh"). */
export interface InsertTap {
  onFresh?: (events: RawEvent[]) => void;
}

export function createIngestSink(
  store: Pick<IUsageStore, 'insert' | 'listIngestState' | 'setIngestState'>,
  tap: InsertTap,
  logger: Logger = defaultLogger,
): IngestSink {
  return {
    insert: async (events) => {
      const result = await store.insert(events);
      if (result.fresh.length > 0) {
        try {
          tap.onFresh?.(result.fresh);
        } catch (err) {
          // The export is best effort; it must never fail an ingest.
          logger.warn('ingest', 'the fresh-row listener failed', err);
        }
      }
      return result;
    },
    listIngestState: () => store.listIngestState(),
    setIngestState: (state) => store.setIngestState(state),
  };
}
