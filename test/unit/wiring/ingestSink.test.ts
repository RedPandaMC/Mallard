import { strict as assert } from 'assert';
import type { IngestState, InsertResult, RawEvent } from '../../../src/extension-backend/domain/contracts';
import { createIngestSink, FRESH_GROUP_ROWS } from '../../../src/extension-backend/wiring/ingestSink';
import type { InsertTap } from '../../../src/extension-backend/wiring/ingestSink';
import { makeRaw } from '../helpers';

function fakeStore() {
  const seen = new Set<string>();
  const states = new Map<string, IngestState>();
  return {
    states,
    insert: async (events: RawEvent[]): Promise<InsertResult> => {
      const fresh = events.filter((e) => !seen.has(e.id));
      for (const e of fresh) seen.add(e.id);
      return { inserted: fresh.length, fresh, updated: 0, rejected: 0 };
    },
    listIngestState: async () => [...states.values()],
    setIngestState: async (s: IngestState) => void states.set(s.file, s),
  };
}

const silent = (warnings: string[] = []) => ({ debug() {}, info() {}, warn: (_t: string, m: string) => void warnings.push(m), error() {} });

describe('createIngestSink — the connectors\' view of the store, and the export tap', () => {
  it('passes inserts and the per-file read state through to the store', async () => {
    const store = fakeStore();
    const sink = createIngestSink(store, {}, silent());
    const result = await sink.insert([makeRaw({ id: 'a', ts: 1 })]);
    assert.deepEqual(result.fresh.map((e) => e.id), ['a']);
    const state: IngestState = { file: '/f', size: 1, mtimeMs: 2, byteOffset: 1, headHash: 'h' };
    await sink.setIngestState(state);
    assert.deepEqual(await sink.listIngestState(), [state]);
  });

  it('holds new rows back and hands them to the tap in groups: when a group is full, and when the pass ends', async () => {
    const calls: string[][] = [];
    const seen = (): string[][] => calls;
    const tap: InsertTap = { onFresh: (rows) => void calls.push(rows.map((r) => r.id)) };
    const sink = createIngestSink(fakeStore(), tap, silent());

    await sink.insert([makeRaw({ id: 'a', ts: 1 }), makeRaw({ id: 'b', ts: 2 })]);
    assert.deepEqual(seen(), [], 'two rows: not worth a batch yet');
    await sink.insert([makeRaw({ id: 'a', ts: 1 })]);
    assert.deepEqual(seen(), [], 'a re-read row is not fresh');
    sink.flush!();
    assert.deepEqual(seen(), [['a', 'b']]);
    sink.flush!();
    assert.equal(seen().length, 1, 'nothing pending: nothing emitted');

    const many = Array.from({ length: FRESH_GROUP_ROWS }, (_, i) => makeRaw({ id: `m${i}`, ts: i }));
    await sink.insert(many);
    assert.equal(seen().length, 2, 'a full group goes out at once');
    assert.equal(seen()[1]!.length, FRESH_GROUP_ROWS);
  });

  it('works with no listener set yet, and never lets a failing listener fail the ingest', async () => {
    const sink = createIngestSink(fakeStore(), {}, silent());
    await sink.insert([makeRaw({ id: 'a', ts: 1 })]);
    assert.doesNotThrow(() => sink.flush!());

    const warnings: string[] = [];
    const tap: InsertTap = { onFresh: () => { throw new Error('exporter exploded'); } };
    const noisy = createIngestSink(fakeStore(), tap, silent(warnings));
    await noisy.insert([makeRaw({ id: 'a', ts: 1 })]);
    assert.doesNotThrow(() => noisy.flush!());
    assert.deepEqual(warnings, ['the fresh-row listener failed']);
  });

  it('announces a finished pass once, only when it handed rows to the store, and survives a failing listener', async () => {
    const store = { insert: async () => ({ fresh: [], inserted: 0, updated: 0, rejected: 0 }), listIngestState: async () => [], setIngestState: async () => {} };
    let passes = 0;
    const warnings: string[] = [];
    const logger = { debug() {}, info() {}, warn: (_t: string, m: string) => void warnings.push(m), error() {} };
    const tap = { onPass: () => { passes++; } };
    const sink = createIngestSink(store, tap, logger);
    await sink.flush!();
    assert.equal(passes, 0, 'a pass with no rows says nothing');
    await sink.insert([]);
    await sink.flush!();
    assert.equal(passes, 0, 'an empty insert is not rows');
    await sink.insert([{ id: 'a' } as never]);
    await sink.insert([{ id: 'b' } as never]);
    await sink.flush!();
    assert.equal(passes, 1, 'rows already known to the store still count: another window may have stored them first');
    await sink.flush!();
    assert.equal(passes, 1, 'and the announcement is spent until the next rows');
    const failing = createIngestSink(store, { onPass: () => { throw new Error('boom'); } }, logger);
    await failing.insert([{ id: 'c' } as never]);
    assert.doesNotThrow(() => failing.flush!());
    assert.deepEqual(warnings, ['the pass listener failed']);
  });
});
