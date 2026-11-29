/**
 * The re-recorded `alerts` golden (test/golden/expected/alerts*.json, driven by
 * AlertService + RestrictionEngine on the flat rules) against what the old
 * recording said, frozen below as OLD. The old recording came from the JSON
 * rules language; it differs from the new one only as INTENDED_DIFFERENCES.md
 * lists (D7, D8, D15, B6), and each difference is asserted here rather than
 * waved through.
 */
import { strict as assert } from 'assert';
import { alertSequence } from '../golden/pipeline';
import { loadExpected } from '../golden/support/canon';
import { diffGolden } from '../golden/support/diff';
import { GOLDEN_TZS } from '../golden/support/time';

interface RecordedStep {
  local: string;
  warnings: string[];
  restriction: { active: boolean; ruleId: string; reasonMessage: string; isRestricted: boolean };
}

/** [local time, toasts by rule id, restriction rule id, isRestricted] as the old recording had them (identical in every zone). */
const OLD: Array<[string, string[], string, boolean]> = [
  ['01-31T21:00', [], '', false],
  ['01-31T21:30', [], '', false],
  ['01-31T22:00', ['builtin:budget:80', 'builtin:daily'], '', false],
  ['01-31T22:30', ['builtin:branch:feature/x', 'busy-day', 'month-escalation:1', 'sonnet-heavy'], '', false],
  ['01-31T22:40', ['velocity-rule'], '', false],
  ['01-31T22:45', [], '', false],
  ['01-31T23:00', ['builtin:velocity', 'month-escalation:2', 'velocity-rule'], 'restrict-heavy-day', true],
  ['01-31T23:30', ['builtin:budget:100', 'month-escalation:3', 'sonnet-heavy'], 'restrict-over-budget', false],
  ['02-01T00:00', [], '', false],
  ['02-01T00:30', [], '', false],
  ['02-01T01:00', ['builtin:budget:80', 'builtin:daily'], '', false],
  ['02-01T01:30', [], '', false],
  ['02-01T05:30', ['builtin:budget:80', 'builtin:branch:feature/x'], 'restrict-snoozed', true],
  ['02-01T09:30', ['busy-day'], 'restrict-snoozed', true],
  ['02-01T09:35', ['builtin:budget:80', 'builtin:branch:feature/x'], 'restrict-snoozed', true],
];

/** The text a rule's toast starts with, by rule id (the friendly titles; the converted rules have no title of their own, so the metric's label). */
const TOAST_OF: Record<string, string> = {
  'builtin:budget:80': "You've used ",
  'builtin:budget:100': 'Monthly budget exceeded (',
  'builtin:daily': 'Daily credit alert: ',
  'builtin:velocity': 'Spending fast: about ',
  'builtin:branch:feature/x': "Branch 'feature/x' reached its credit cap",
  'busy-day': "Today's credits — now ",
  'month-escalation:1': 'Credits this month — now 235 credits',
  'month-escalation:2': 'Credits this month — now 300 credits',
  'month-escalation:3': 'Credits this month — now 306 credits',
  'sonnet-heavy': 'claude-sonnet-4-5-20250929 credits — now ',
  'velocity-rule': 'Credits per hour — now ',
};

function ruleOfToast(text: string): string {
  const hit = Object.entries(TOAST_OF).find(([, prefix]) => text.startsWith(prefix));
  assert.ok(hit, `unrecognised toast: ${text}`);
  return hit[0];
}

for (const tz of GOLDEN_TZS) {
  describe(`the alerts golden against the old recording — ${tz}`, () => {
    let recorded: RecordedStep[];
    before(async () => {
      recorded = (await loadExpected('alerts', tz)) as RecordedStep[];
    });

    it('is what the harness records today (this runs without ingesting the fixtures, which the full pipeline test does)', async function () {
      this.timeout(30_000);
      const diff = diffGolden(await alertSequence({ tz }), recorded);
      assert.equal(diff, null, `alerts (${tz}) no longer matches the recording:\n${diff ?? ''}`);
    });

    it('records the same script', () => {
      assert.deepEqual(recorded.map((s) => s.local.slice(5)), OLD.map((s) => s[0]));
    });

    it('D25: a toast is a hand-written sentence (built-ins) or "<title> — now <value>, alert when <op> <threshold>" (rules), with units', () => {
      for (const s of recorded) {
        for (const w of s.warnings) {
          if (/^(You've used|Monthly budget exceeded|Daily credit alert|Spending fast|Branch ')/.test(w)) continue;
          assert.match(w, /^.+ — now -?[\d,.]+ credits(\/hour)?, alert when (>|>=|<|<=|==|!=) -?[\d,.]+ credits(\/hour)?$/, w);
        }
      }
    });

    it('raises the same toasts at the same steps, except the documented cooldown boundary', () => {
      // `sonnet-heavy` last fired at 22:30 with a 1 h cooldown, and the old rules language raised it again at EXACTLY
      // 23:30. Flat rules treat the boundary like the built-ins always did (blocked while elapsed <= cooldown), which the
      // same recording shows for the 4 h built-ins; only that firing goes.
      const expected = OLD.map(([local, toasts]) => (local === '01-31T23:30' ? toasts.filter((id) => id !== 'sonnet-heavy') : toasts));
      assert.deepEqual(
        recorded.map((s) => s.warnings.map(ruleOfToast)),
        expected,
      );
    });

    it('D7: the built-in velocity toast carries the least-squares rate, and fires where that rate crosses the threshold', () => {
      const at = (local: string) => recorded.find((s) => s.local.endsWith(local))!;
      assert.ok(at('01-31T23:00').warnings.includes('Spending fast: about 101 credits/hour (limit 100)'));
      // The same number the rule-based alert has always read; the old built-in said "about 100" (first to last).
      assert.ok(at('01-31T23:00').warnings.includes('Credits per hour — now 101.1 credits/hour, alert when > 90 credits/hour'));
      // At 22:40 the least-squares rate (91.15) is under the built-in threshold of 100: only the rule fires.
      assert.deepEqual(at('01-31T22:40').warnings, ['Credits per hour — now 91.2 credits/hour, alert when > 90 credits/hour']);
    });

    it('D8: the month rollover re-fires the 80 % alert on the first snapshot of the new month', () => {
      const at = (local: string) => recorded.find((s) => s.local.endsWith(local))!.warnings.map(ruleOfToast);
      assert.ok(at('01-31T22:00').includes('builtin:budget:80'));
      assert.ok(at('02-01T01:00').includes('builtin:budget:80'), 'only 3 h after the January firing, but a new YYYY-MM key');
    });

    it('B6 and D15: restriction differs from the old recording only where a velocity restriction now matches or the importer skipped a rule', () => {
      recorded.forEach((s, i) => {
        const [local, , oldRule, oldRestricted] = OLD[i]!;
        const now = s.restriction;
        if (now.ruleId === 'restrict-velocity') return; // B6: never matched before, now follows the alert history
        if (oldRule === 'restrict-snoozed') {
          // The importer reports a rule with `snoozeUntil` instead of converting it.
          assert.equal(now.ruleId, '', local);
          return;
        }
        assert.deepEqual([now.ruleId, now.isRestricted], [oldRule, oldRestricted], local);
      });
    });

    it('B6: the velocity restriction follows the least-squares rate of the alert history', () => {
      assert.deepEqual(
        recorded.map((s) => [s.local.slice(5), s.restriction.ruleId, s.restriction.isRestricted] as const),
        [
          ['01-31T21:00', '', false], // one sample: no rate yet
          ['01-31T21:30', 'restrict-velocity', true],
          ['01-31T22:00', 'restrict-velocity', true],
          ['01-31T22:30', 'restrict-velocity', true],
          ['01-31T22:40', 'restrict-velocity', true],
          ['01-31T22:45', 'restrict-velocity', true],
          ['01-31T23:00', 'restrict-heavy-day', true], // declared before the velocity rule
          ['01-31T23:30', 'restrict-over-budget', false], // declared first, and snoozed for 30 minutes
          ['02-01T00:00', '', false], // the counter fell: the rate window restarts, and the snooze is over
          ['02-01T00:30', 'restrict-velocity', true],
          ['02-01T01:00', 'restrict-velocity', true],
          ['02-01T01:30', 'restrict-velocity', true],
          ['02-01T05:30', '', false], // the 01:30 sample is more than an hour old
          ['02-01T09:30', '', false],
          ['02-01T09:35', 'restrict-velocity', true],
        ],
      );
    });

    it('the restriction reason is the metric label and the condition, without a value that would change with every snapshot', () => {
      const reasons = new Set(recorded.filter((s) => s.restriction.active).map((s) => s.restriction.reasonMessage));
      assert.deepEqual([...reasons].sort(), [
        'Credits per hour > 1 credit/hour',
        'Monthly budget used >= 100%',
        "Today's credits > 150 credits",
      ]);
    });
  });
}
