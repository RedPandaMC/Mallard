import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import { WIRE_FIXTURE_PATH, wireBatchesOf } from '../../golden/goldens';
import { loadExpectedSync } from '../../golden/frozen';
import { goldenText } from '../../golden/support/canon';

/**
 * The Python server's contract test (src/server/tests/test_golden_wire.py) reads a committed copy of the
 * recorded wire batches. It must be exactly what the stream recordings say: re-record with
 * `npx tsx test/golden/record.ts`, which writes both.
 */
describe('golden wire fixture for the server contract test', () => {
  it('is the recorded stream-events + stream-envelope, batch by batch', () => {
    const expected = wireBatchesOf(loadExpectedSync('stream-events', 'UTC'), loadExpectedSync('stream-envelope', 'UTC'));
    assert.equal(
      readFileSync(WIRE_FIXTURE_PATH, 'utf8'),
      goldenText(expected),
      'src/server/tests/fixtures/golden_wire_batches.json is stale: run npx tsx test/golden/record.ts',
    );
  });

  it('refuses a recording whose envelope disagrees with its events', () => {
    assert.throws(() => wireBatchesOf([[{ id: 'a' }]], [{ eventCount: 2 }]), /batch 0: the envelope says 2 events/);
  });

  it('carries each batch envelope: v1, hashed instance, send time and offset', () => {
    const [first] = wireBatchesOf(loadExpectedSync('stream-events', 'UTC'), loadExpectedSync('stream-envelope', 'UTC')) as Array<Record<string, unknown>>;
    assert.equal(first!['schema_version'], 1);
    assert.match(String(first!['instance_id']), /^[0-9a-f]{64}$/);
    assert.equal(typeof first!['sent_at'], 'number');
    assert.equal(first!['tz_offset_minutes'], 0);
    assert.ok(!('eventCount' in first!));
  });
});
