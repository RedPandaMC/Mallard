import type { Surface } from '../domain/types';

/**
 * What a connector's `mapRow` knows about the moment of the parse. Nothing in
 * here is a price: rows are stored unpriced and priced when they are read.
 */
export interface ParseContext {
  now: number;
  /** Repo to attribute these events to (active workspace repo at parse time). */
  repo?: string;
  /** Git branch active at parse time. */
  branch?: string;
  /** Language of the active editor at parse time (VS Code languageId). */
  language?: string;
  /**
   * Events with ts at or after this are "live" and may take the heuristic
   * repo/branch above. Absent when the file has no `ingest_state` row yet (a
   * first/backfill pass: nothing is live and heuristic attribution is skipped
   * entirely, because a backfilled row's usage happened before the current
   * editor state existed). See BaseFileConnector.buildContext for the rule.
   */
  liveThresholdMs?: number;
  /** Explicit surface override; connectors otherwise derive it per row. */
  surface?: Surface;
}

/** Where a mapped row came from (an NDJSON line; absent entirely for rows of a SQLite span database). */
export interface RowSource {
  /** The file as the tailer was given it (the `ingest_state` key). */
  file: string;
  /** Absolute byte offset of the line's first byte in `file`; stable across passes. */
  lineStartOffset: number;
}
