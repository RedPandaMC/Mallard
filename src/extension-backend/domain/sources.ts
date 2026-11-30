import type { SourceKind } from './types';

/**
 * True when every source with data is Claude Code, so GitHub (a Copilot billing account) has nothing to
 * verify. No data yet is not "Claude only": the user may still have Copilot to set up.
 */
export function isClaudeOnly(sources: readonly SourceKind[]): boolean {
  return sources.length > 0 && sources.every((s) => s === 'claude-code');
}

/** What the status pill says while all is well, by the sources that have data. */
export function trackingMessage(sources: readonly SourceKind[]): string {
  if (sources.length === 0) return 'Tracking from local logs';
  if (isClaudeOnly(sources)) return 'Tracking from local Claude Code logs';
  if (sources.every((s) => s !== 'claude-code')) return 'Tracking from local Copilot logs';
  return 'Tracking from local Copilot and Claude Code logs';
}
