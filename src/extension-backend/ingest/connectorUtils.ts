/* c8 ignore next */
import type { Surface } from '../domain/types';

export type AnyRecord = Record<string, unknown>;

/**
 * A finite number from a number, a bigint (SQLite INTEGER columns are read as
 * bigints so values above 2^53 survive) or a non-blank numeric string, else undefined.
 */
function finite(v: unknown): number | undefined {
  // Number('') and Number('  ') are 0, which would turn a blank field into a real zero.
  const n =
    typeof v === 'string' ? (v.trim() === '' ? NaN : Number(v)) :
    typeof v === 'number' ? v :
    typeof v === 'bigint' ? Number(v) :
    NaN;
  return Number.isFinite(n) ? n : undefined;
}

export function num(v: unknown): number | undefined {
  const n = finite(v);
  return n !== undefined && n >= 0 ? n : undefined;
}

export function pick(attrs: AnyRecord, keys: string[]): unknown {
  for (const k of keys) {
    if (attrs[k] != null) return attrs[k];
  }
  return undefined;
}

export function toSurface(v: unknown): Surface {
  const s = String(v ?? '').toLowerCase();
  if (s.includes('inline') || s.includes('completion')) return 'inline';
  if (s.includes('agent')) return 'agent';
  if (s.includes('edit')) return 'edit';
  if (s.includes('chat')) return 'chat';
  return 'unknown';
}

/** djb2 hash — stable short key for a file path, used to namespace event ids. */
export function fileKeyOf(filePath: string): string {
  let hash = 5381;
  for (let i = 0; i < filePath.length; i++) hash = ((hash << 5) + hash + filePath.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

// date, time (hh:mm then optional seconds/fraction, validated by Date.parse), rest = zone.
const DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}[\d:.]*)(.*)$/;
const ZONE_RE = /^[+-]\d{2}:?\d{0,2}$/;

/**
 * Epoch ms for a timestamp string, or NaN. A date-time with no zone designator
 * is read as UTC, never host-local: exporters that write a naive
 * "YYYY-MM-DD HH:MM:SS.fff" hold the UTC instant, and Date.parse would shift
 * every such event by the machine's UTC offset.
 */
export function parseTimestampString(s: string): number {
  const t = s.trim();
  // Epoch milliseconds carried as text.
  if (/^\d+\.?\d*$/.test(t)) return Number(t);
  const m = DATE_TIME_RE.exec(t);
  if (!m) return Date.parse(t);
  const zone = (m[3] ?? '').trim().toUpperCase();
  if (zone === '' || zone === 'Z') return Date.parse(`${m[1]}T${m[2]}Z`);
  if (!ZONE_RE.test(zone)) return Date.parse(t);
  // "+02:00", "+0200" and the short "-08" all normalise to "+hh:mm".
  const digits = zone.slice(1).replace(':', '');
  return Date.parse(`${m[1]}T${m[2]}${zone[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || '00'}`);
}

/**
 * Parse an event timestamp from a raw row, or undefined when the row has no
 * parseable timestamp. Callers should skip such rows: falling back to "now"
 * would mis-bucket the event into the current period and, because the id is
 * derived from ts, re-insert the same row with a fresh id on every ingest run.
 */
export function parseTimestamp(row: AnyRecord): number | undefined {
  const raw = row['timestamp'] ?? row['time'];
  const ts =
    typeof raw === 'string' ? parseTimestampString(raw) :
    typeof raw === 'number' ? raw :
    typeof raw === 'bigint' ? Number(raw) :
    NaN;
  if (Number.isFinite(ts)) return ts;
  // OTel spans carry a nanosecond epoch instead of an ISO/ms timestamp.
  return nanosToMs(row['startTimeUnixNano'] ?? row['timeUnixNano']);
}

const NANOS_PER_MS = 1_000_000n;

/**
 * Epoch ms of a nanosecond epoch (a number, a numeric string or a bigint), or
 * undefined. Integers above 2^53 (every nanosecond epoch since 1970-04) are
 * divided as bigints, so the millisecond is exact instead of at the mercy of
 * double rounding.
 */
function nanosToMs(v: unknown): number | undefined {
  if (typeof v === 'bigint') return Number(v / NANOS_PER_MS);
  if (typeof v === 'string' && /^\d{16,}$/.test(v.trim())) return Number(BigInt(v.trim()) / NANOS_PER_MS);
  const n = finite(v);
  return n === undefined ? undefined : Math.floor(n / 1e6);
}

/** Unwrap an OTLP attribute value ({ stringValue | intValue | … }) to a scalar. */
function unwrapOtelValue(v: unknown): unknown {
  if (v && typeof v === 'object') {
    const o = v as AnyRecord;
    return o['stringValue'] ?? o['intValue'] ?? o['doubleValue'] ?? o['boolValue'] ?? v;
  }
  return v;
}

/**
 * Normalise an OTel span's `attributes` into a flat `{ key: value }` map.
 * Handles both the OTLP array form (`[{ key, value: { stringValue } }]`) and a
 * plain object map; anything else yields an empty map.
 */
export function flattenOtelAttributes(attrs: unknown): AnyRecord {
  if (Array.isArray(attrs)) {
    const out: AnyRecord = {};
    for (const item of attrs) {
      const kv = item as { key?: unknown; value?: unknown };
      if (typeof kv.key === 'string') out[kv.key] = unwrapOtelValue(kv.value);
    }
    return out;
  }
  return attrs && typeof attrs === 'object' ? (attrs as AnyRecord) : {};
}
