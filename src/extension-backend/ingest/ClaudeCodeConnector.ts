/* c8 ignore next */
import * as path from 'path';
import type { RawEvent } from '../domain/contracts';
import { ParseContext } from './otelParse';
import { locateClaudeCodeLogDirs } from './locate';
import { Surface } from '../domain/types';
import { mergeClaudeDuplicate } from '../store/eventRules';
import { BaseFileConnector } from './BaseFileConnector';
import type { IngestSink } from './BaseFileConnector';
import { oneHourPart } from '../domain/groupEvents';
import { AnyRecord, num, parseTimestamp } from './connectorUtils';
import { needlePrefilter } from './ndjsonTail';
import type { ConnectorCapabilities } from './LogConnector';
import type { IWorkspaceFolderMatcher } from './WorkspaceFolderMatcher';
import type { IFsWatcher } from './IFsWatcher';
import type { Logger } from '../util/logger';

/** Model id Claude Code writes for locally generated (non-API) assistant lines. */
const SYNTHETIC_MODEL = '<synthetic>';

/** Only lines that carry usage can produce a row: everything else is skipped before it is parsed. */
const USAGE_LINE = needlePrefilter('"usage"');

/** True when an assistant message's content blocks include a tool call. */
function hasToolUse(content: unknown): boolean {
  return Array.isArray(content) && content.some(
    (b) => typeof b === 'object' && b !== null && (b as AnyRecord)['type'] === 'tool_use',
  );
}

/** `v` when it is a plain object, else undefined. */
function asRecord(v: unknown): AnyRecord | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as AnyRecord) : undefined;
}

export class ClaudeCodeConnector extends BaseFileConnector {
  readonly id = 'claude-code';
  readonly displayName = 'Claude Code';

  readonly capabilities: ConnectorCapabilities = {
    tokenFields: ['promptTokens', 'completionTokens', 'cacheCreationTokens', 'cacheCreation1hTokens', 'cacheReadTokens', 'thinkingTokens'],
    costCategories: ['input', 'output', 'cache_creation', 'cache_read', 'thinking'],
    supportsRepoAttribution: true,
    sources: ['ndjson'],
  };

  constructor(
    sink: IngestSink,
    private readonly folderMatcher: IWorkspaceFolderMatcher,
    fsWatcher?: IFsWatcher,
    logger?: Logger,
  ) {
    super(sink, fsWatcher, logger);
  }

  protected override linePrefilter(): (line: Buffer) => boolean {
    return USAGE_LINE;
  }

  protected async discover(): Promise<{ globs: string[]; allowedRoots: string[]; searchedDirs: string[] }> {
    const dirs = await locateClaudeCodeLogDirs();
    /* c8 ignore next */
    if (dirs.length === 0) return { globs: [], allowedRoots: [], searchedDirs: [] };

    /* c8 ignore start */
    this.logPaths = dirs;
    const globs = dirs.map((d) => path.join(d, '**', '*.jsonl').replace(/\\/g, '/'));
    return { globs, allowedRoots: dirs, searchedDirs: dirs };
    /* c8 ignore stop */
  }

  mapRow(row: AnyRecord, ctx: ParseContext): RawEvent | null {
    if (row['type'] !== 'assistant') return null;

    const msg   = (row['message']  as AnyRecord | undefined) ?? row;
    const usage = (msg['usage']    as AnyRecord | undefined) ?? (row['usage'] as AnyRecord | undefined);
    if (!usage) return null;

    const model = String(
      (msg as AnyRecord)['model'] ??
      row['model'] ??
      (msg as AnyRecord)['gen_ai.request.model'] ??
      row['gen_ai.request.model'] ?? '',
    );
    if (!model || model === SYNTHETIC_MODEL) return null;

    const prompt        = num(usage['input_tokens']  ?? usage['prompt_tokens']);
    const completion    = num(usage['output_tokens'] ?? usage['completion_tokens']);
    // Cache writes carry their lifetime: `cache_creation: { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens }`
    // splits the flat `cache_creation_input_tokens`, and the 1-hour part is billed at 2x the input rate (the
    // 5-minute part at 1.25x). Without the object (older logs) every write is a default 5-minute one.
    const split         = asRecord(usage['cache_creation']);
    const written5m     = num(split?.['ephemeral_5m_input_tokens']);
    const written1h     = num(split?.['ephemeral_1h_input_tokens']);
    const cacheCreation = num(usage['cache_creation_input_tokens']) ?? (written5m !== undefined || written1h !== undefined ? (written5m ?? 0) + (written1h ?? 0) : undefined);
    const cacheRead     = num(usage['cache_read_input_tokens']);
    // Reasoning tokens are part of `output_tokens`: Claude Code reports them in `output_tokens_details`.
    const thinking      = num(usage['thinking_tokens'] ?? usage['output_thinking_tokens'] ?? asRecord(usage['output_tokens_details'])?.['thinking_tokens']);
    const ts            = parseTimestamp({ ...row, ...msg });
    if (ts === undefined) return null;

    // A line that used no tokens in any category has nothing to count.
    if ([prompt, completion, cacheCreation, cacheRead, thinking].every((n) => n === undefined || n === 0)) return null;

    // Surface comes from the line itself: sub-agent (sidechain) turns and turns
    // that call tools are agent work, plain replies are chat. An explicit
    // ctx.surface still overrides.
    const surface: Surface =
      ctx.surface ?? (row['isSidechain'] === true || hasToolUse(msg['content']) ? 'agent' : 'chat');

    const sessionId  = typeof row['sessionId'] === 'string' ? row['sessionId'] : undefined;
    const sessionKey = sessionId ? sessionId.slice(-8) : 'cc';
    // Claude Code records the session's working directory per line; match that
    // against the open workspace folders for per-repo attribution in multi-root
    // workspaces. (sessionId is a random UUID and can't identify the folder.)
    const cwd = typeof row['cwd'] === 'string' ? row['cwd'] : undefined;
    const resolvedRepo = cwd ? this.folderMatcher.resolve(cwd) : undefined;
    // cwd is recorded in the log line itself, so it stays valid for backfill;
    // the ctx fallback is the active-editor heuristic and only applies to
    // live rows (see ParseContext.liveThresholdMs). `attribution` qualifies
    // `repo`; the branch is the line's own `gitBranch` (authoritative, valid
    // for backfill too) and only falls back to the live-gated heuristic when
    // the line carries none.
    const live = ctx.liveThresholdMs !== undefined && ts >= ctx.liveThresholdMs;
    const repo = resolvedRepo ?? (live ? ctx.repo : undefined);
    const lineBranch = typeof row['gitBranch'] === 'string' && row['gitBranch'] ? row['gitBranch'] : undefined;
    const attribution = resolvedRepo !== undefined ? ('authoritative' as const)
      : repo !== undefined ? ('heuristic' as const)
      : lineBranch !== undefined ? ('authoritative' as const) : undefined;
    const branch = lineBranch ?? (live ? ctx.branch : undefined);
    // Session logs carry no language; it is always the live-gated
    // active-editor heuristic.
    const language = live ? ctx.language : undefined;

    // One API message is logged as several lines (one per content block) that
    // share `message.id` + `requestId` and repeat/accumulate the same usage, so
    // that pair identifies the message: re-ingests and streaming duplicates
    // collapse onto one row, and a resumed session replaying history under a
    // new sessionId does not double-count (hence no sessionKey in this id).
    // Lines without a message id fall back to a per-line uuid/requestId, which
    // keeps two same-ms turns from colliding on the composite id.
    const messageId = typeof msg['id'] === 'string' && msg['id'] ? msg['id'] : undefined;
    const requestId = typeof row['requestId'] === 'string' && row['requestId'] ? row['requestId'] : undefined;
    const uniq = (typeof row['uuid'] === 'string' && row['uuid']) || requestId || '';
    const id = messageId !== undefined
      ? `claude-code:${messageId}${requestId ? `:${requestId}` : ''}`
      : `claude-code:${sessionKey}:${ts}:${model}${uniq ? `:${uniq}` : ''}`;

    return {
      id,
      ts,
      modelId: model,
      surface,
      source: 'claude-code',
      repo: repo ?? null,
      branch: branch ?? null,
      attribution: attribution ?? null,
      language: language ?? null,
      requests: 1,
      promptTokens: prompt ?? null,
      completionTokens: completion ?? null,
      cacheReadTokens: cacheRead ?? 0,
      cacheCreationTokens: cacheCreation ?? 0,
      ...oneHourPart(Math.min(written1h ?? 0, cacheCreation ?? 0)),
      thinkingTokens: thinking ?? 0,
    };
  }

  /**
   * Collapse two lines of one streamed message: usage only grows as the stream
   * progresses, so each token column keeps its maximum (the store's own rule,
   * shared so the batch and the store agree), the message is agent work if any
   * of its lines called a tool, and it happened at its latest line.
   */
  protected override mergeDuplicate(kept: RawEvent, incoming: RawEvent): RawEvent {
    return { ...mergeClaudeDuplicate(kept, incoming), ts: Math.max(kept.ts, incoming.ts) };
  }
  /* c8 ignore next */
}
