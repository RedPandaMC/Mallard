/* c8 ignore next */
import * as path from 'path';
import type { RawEvent } from '../domain/contracts';
import { ParseContext, RowSource } from './otelParse';
import { BaseFileConnector } from './BaseFileConnector';
import type { IngestSink } from './BaseFileConnector';
import {
  AnyRecord,
  fileKeyOf,
  flattenOtelAttributes,
  num,
  parseTimestamp,
  pick,
  toSurface,
} from './connectorUtils';
import { forwardSlashFilename } from './ndjsonTail';
import type { CopilotOtelSource } from '../config';
import type { ConnectorCapabilities, DiscoverResult } from './LogConnector';
import type { SetupRequirement } from './SetupRequirement';
import type { IFsWatcher } from './IFsWatcher';
import type { Logger } from '../util/logger';

/** Query for the SQLite span source (Copilot's span database, opened read-only). */
const SQLITE_SPAN_QUERY = 'SELECT * FROM spans';

/**
 * GitHub Copilot connector. Copilot writes no usage log by default; local usage
 * requires its OpenTelemetry exporter, whose target (a JSONL file or SQLite DB)
 * is resolved from settings by `resolveOtel`. When nothing is configured the
 * connector reports empty and its [[SetupRequirement]] nudges the user to enable
 * the exporter (see ConnectorSetupGate).
 */
export class CopilotConnector extends BaseFileConnector {
  readonly id = 'copilot';
  readonly displayName = 'GitHub Copilot';

  readonly capabilities: ConnectorCapabilities = {
    tokenFields: ['promptTokens', 'completionTokens'],
    costCategories: ['input', 'output'],
    supportsRepoAttribution: true,
    sources: ['ndjson', 'sqlite'],
  };

  constructor(
    sink: IngestSink,
    private readonly resolveOtel: () => CopilotOtelSource,
    private readonly setupRequirements: SetupRequirement[] = [],
    fsWatcher?: IFsWatcher,
    logger?: Logger,
  ) {
    super(sink, fsWatcher, logger);
  }

  override getSetupRequirements(): SetupRequirement[] {
    return this.setupRequirements;
  }

  protected async discover(): Promise<DiscoverResult> {
    const otel = this.resolveOtel();
    if (otel.kind === 'none') return { globs: [], allowedRoots: [], searchedDirs: [] };

    const dir = path.dirname(otel.path);
    this.logPaths = [otel.path];
    if (otel.kind === 'sqlite') {
      return { kind: 'sqlite', dbPath: otel.path, query: SQLITE_SPAN_QUERY, allowedRoots: [dir], searchedDirs: [dir] };
    }
    return { globs: [otel.path.replace(/\\/g, '/')], allowedRoots: [dir], searchedDirs: [dir] };
  }

  mapRow(row: AnyRecord, ctx: ParseContext, src?: RowSource): RawEvent | null {
    // OTel spans nest usage under `attributes` (OTLP array or flat map, even
    // both in one file); other shapes keep fields at the top level.
    const attrs = row['attributes'] !== undefined ? flattenOtelAttributes(row['attributes']) : row;
    const model = pick(attrs, ['gen_ai.request.model', 'gen_ai.response.model', 'model']);
    if (!model) return null;

    const prompt     = num(pick(attrs, ['gen_ai.usage.input_tokens',  'gen_ai.usage.prompt_tokens',     'input_tokens']));
    const completion = num(pick(attrs, ['gen_ai.usage.output_tokens', 'gen_ai.usage.completion_tokens', 'output_tokens']));
    const ts         = parseTimestamp(row) ?? parseTimestamp(attrs);
    if (ts === undefined) return null;

    const surfaceHint =
      pick(attrs, ['gen_ai.operation.surface', 'surface', 'gen_ai.operation.name']) ?? row['name'];

    // Event ids embed a hash of the file with forward
    // slashes (the spelling earlier versions used), so ids stay what they were; rows of a SQLite database share 'cp'.
    const fileKey = src !== undefined ? fileKeyOf(forwardSlashFilename(src.file)) : 'cp';
    // An OTel span carries a unique span id; use it so multiple completions to
    // the same model within one reported timestamp (coarse exporter clocks) don't
    // collapse onto one composite id. The span id is stable in the source, so
    // re-ingest still dedups to one row. Without one, the line's byte offset
    // keeps same-millisecond, same-model spans apart (and is just as stable).
    const spanId =
      pick(row, ['span_id', 'spanId', 'spanID']) ?? pick(attrs, ['span_id', 'spanId', 'spanID']);
    const rowKey = spanId
      ? `${fileKey}:${String(spanId)}`
      : `${fileKey}:${ts}:${String(model)}${src !== undefined ? `:${src.lineStartOffset}` : ''}`;

    // Copilot's OTel lines carry no workspace path, so repo/branch can only
    // come from the active-editor heuristic — and only for live rows.
    // Backfilled rows stay unattributed rather than being blamed on whatever
    // repo happens to be focused at parse time.
    const live = ctx.liveThresholdMs !== undefined && ts >= ctx.liveThresholdMs;
    const repo = live ? ctx.repo : undefined;
    const branch = live ? ctx.branch : undefined;
    // Language: some OTel exports carry it per span (authoritative for the
    // row); otherwise the live-gated active-editor heuristic, like repo.
    const rowLanguage = pick(attrs, ['gen_ai.request.language', 'language', 'languageId']);
    const language = rowLanguage !== undefined ? String(rowLanguage) : live ? ctx.language : undefined;

    return {
      id: `local:${rowKey}`,
      ts,
      modelId: String(model),
      surface: toSurface(surfaceHint),
      source: 'local',
      repo: repo ?? null,
      branch: branch ?? null,
      attribution: repo !== undefined ? 'heuristic' : null,
      language: language ?? null,
      requests: 1,
      promptTokens: prompt ?? null,
      completionTokens: completion ?? null,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      thinkingTokens: 0,
    };
  }
  /* c8 ignore next */
}
