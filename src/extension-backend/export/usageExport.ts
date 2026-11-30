/**
 * "Mallard: Export Usage Data": every stored row, newest first, as CSV or as
 * newline-delimited JSON, priced with the current prices (rows are stored
 * unpriced). Rows are read from the store in chunks and written as they come,
 * so a long history never sits in memory twice.
 *
 * Columns: the original set (`id` ... `language`), then `requests` (a rolled-up
 * row stands for several) and the three token counts the store keeps now.
 * `costByCategory` is a JSON text in both formats, empty/null when absent.
 */
import { promises as fs } from 'fs';
import type { PricingSnapshot, RawEvent } from '../domain/contracts';
import { createPricer } from '../domain/pricing';
import type { IUsageStore } from '../domain/contracts';

export type ExportFormat = 'csv' | 'json';

export const EXPORT_COLUMNS = [
  'id', 'ts', 'modelId', 'surface', 'source', 'credits', 'cost', 'promptTokens', 'completionTokens', 'estimated',
  'repo', 'costByCategory', 'branch', 'attribution', 'language',
  'requests', 'cacheReadTokens', 'cacheCreationTokens', 'thinkingTokens', 'cacheCreation1hTokens',
] as const;

type Cell = string | number | boolean | null;
type ExportRow = Record<(typeof EXPORT_COLUMNS)[number], Cell>;

function toRow(e: RawEvent, price: ReturnType<typeof createPricer>): ExportRow {
  const { credits, cost, costByCategory } = price(e);
  return {
    id: e.id,
    ts: e.ts,
    modelId: e.modelId,
    surface: e.surface,
    source: e.source,
    credits,
    cost,
    promptTokens: e.promptTokens,
    completionTokens: e.completionTokens,
    estimated: true,
    repo: e.repo,
    costByCategory: costByCategory !== undefined && Object.keys(costByCategory).length > 0 ? JSON.stringify(costByCategory) : null,
    branch: e.branch,
    attribution: e.attribution,
    language: e.language,
    requests: e.requests,
    cacheReadTokens: e.cacheReadTokens,
    cacheCreationTokens: e.cacheCreationTokens,
    thinkingTokens: e.thinkingTokens,
    cacheCreation1hTokens: e.cacheCreation1hTokens ?? 0,
  };
}

/** One CSV field: quoted (quotes doubled) when it holds a comma, quote or line break; null is empty. */
export function csvCell(v: Cell): string {
  if (v === null) return '';
  const text = String(v);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const csvHeader = (): string => `${EXPORT_COLUMNS.join(',')}\n`;

/** Rows of one chunk as text lines in `format` (CSV rows, or one JSON object per line). */
export function renderRows(rows: readonly RawEvent[], format: ExportFormat, price: ReturnType<typeof createPricer>): string {
  let out = '';
  for (const e of rows) {
    const row = toRow(e, price);
    out += format === 'json' ? `${JSON.stringify(row)}\n` : `${EXPORT_COLUMNS.map((c) => csvCell(row[c])).join(',')}\n`;
  }
  return out;
}

/** Writes the export to `file`; resolves with the number of rows written. */
export async function exportUsageData(
  file: string,
  format: ExportFormat,
  store: Pick<IUsageStore, 'exportRows'>,
  pricing: PricingSnapshot,
): Promise<number> {
  const price = createPricer(pricing);
  const handle = await fs.open(file, 'w');
  let count = 0;
  try {
    if (format === 'csv') await handle.write(csvHeader());
    for await (const chunk of store.exportRows()) {
      await handle.write(renderRows(chunk, format, price));
      count += chunk.length;
    }
  } finally {
    await handle.close();
  }
  return count;
}
