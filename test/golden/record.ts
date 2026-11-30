/**
 * Records the golden outputs of the current implementation into test/golden/expected/.
 *
 *     npx tsx test/golden/record.ts
 *     (or: bun run golden:record)
 *
 * It computes every golden (see goldens.ts) in each of the six zones, then
 * writes one file per name:
 *   - `<name>.json`          when the output is identical in all six zones
 *                            (events, exports, layout, pricing, ...);
 *   - `<name>.<zone>.json`   when it depends on the zone (snapshots, usage,
 *                            alerts, stream envelope, compaction).
 * Run it only when a recorded behaviour is meant to change, and review the
 * diff. Recordings contain no wall-clock timestamps and no absolute paths, so
 * re-running on an unchanged tree is a no-op diff. (The recordings were first
 * made by the DuckDB stack; the differences the node:sqlite cutover brought are
 * listed in test/golden/INTENDED_DIFFERENCES.md.)
 */
import './support/env';
import { promises as fs } from 'fs';
import * as path from 'path';
import { computeStaticGoldens, computeTzGoldens, TZ_GOLDEN_NAMES, WIRE_FIXTURE_PATH, wireBatchesOf } from './goldens';
import type { GoldenSet } from './goldens';
import { canon, EXPECTED_DIR, expectedPath, goldenText } from './support/canon';
import { GOLDEN_TZS } from './support/time';

async function main(): Promise<void> {
  await fs.mkdir(EXPECTED_DIR, { recursive: true });
  for (const f of await fs.readdir(EXPECTED_DIR)) if (f.endsWith('.json')) await fs.rm(`${EXPECTED_DIR}/${f}`);

  const perTz = new Map<string, GoldenSet>();
  for (const tz of GOLDEN_TZS) {
    const t0 = Date.now();
    perTz.set(tz, await computeTzGoldens(tz));
    console.log(`computed ${tz} in ${Date.now() - t0} ms`);
  }

  let files = 0;
  let entries = 0;
  const write = async (name: string, tz: string | undefined, value: unknown): Promise<void> => {
    const text = goldenText(value);
    await fs.writeFile(expectedPath(name, tz), text);
    files += 1;
    entries += Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 1;
    console.log(`  ${(tz ? `${name}.${tz}` : name).padEnd(40)} ${String(text.split('\n').length - 1).padStart(6)} lines ${String(text.length).padStart(8)} bytes`);
  };

  for (const name of TZ_GOLDEN_NAMES) {
    const texts = GOLDEN_TZS.map((tz) => JSON.stringify(canon(perTz.get(tz)![name])));
    if (texts.every((t) => t === texts[0])) {
      await write(name, undefined, perTz.get('UTC')![name]);
    } else {
      for (const tz of GOLDEN_TZS) await write(name, tz, perTz.get(tz)![name]);
    }
  }
  // The recorded wire batches, for the Python server's contract test (src/server/tests/test_golden_wire.py).
  await fs.mkdir(path.dirname(WIRE_FIXTURE_PATH), { recursive: true });
  const utc = perTz.get('UTC')!;
  await fs.writeFile(WIRE_FIXTURE_PATH, goldenText(wireBatchesOf(utc['stream-events'], utc['stream-envelope'])));
  console.log(`  wire fixture ${path.relative(process.cwd(), WIRE_FIXTURE_PATH)}`);
  const statics = await computeStaticGoldens();
  for (const [name, value] of Object.entries(statics)) await write(name, undefined, value);
  console.log(`recorded ${files} files (${entries} top-level entries) in ${EXPECTED_DIR}`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
