/**
 * The store-level filter: the shared domain `Filter` plus the controls the webview does not need
 * to reason about (branches, sources, pagination).
 */
import type { Filter, SourceKind } from '../domain/types';

export interface RecordFilter extends Filter {
  branches?: string[];
  sources?: SourceKind[];
  limit?: number;
  offset?: number;
}
