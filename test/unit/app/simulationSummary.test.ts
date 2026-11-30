import { strict as assert } from 'assert';
import type { RestrictionSimulateReport } from '../../../src/extension-backend/app/RestrictionEngine';
import { simulationSummary } from '../../../src/extension-backend/app/simulationSummary';
import { DEFAULT_RESTRICTION_STATE } from '../../../src/extension-backend/domain/types';
import type { FlatAlertRule } from '../../../src/extension-backend/domain/contracts';

const rule = (id: string, restrict?: boolean): FlatAlertRule => ({ id, metric: 'today.credits', op: '>', value: 1, cooldown: '1h', severity: 'warning', ...(restrict ? { restrict } : {}) });
const report = (rules: FlatAlertRule[], desired: Partial<RestrictionSimulateReport['desired']> = {}): RestrictionSimulateReport => ({
  state: { ...DEFAULT_RESTRICTION_STATE },
  rules,
  desired: { active: null, reason: null, cleared: false, held: false, matching: [], ...desired },
});

describe('simulationSummary: one sentence for a dry run', () => {
  it('says what to do when no rule can restrict', () => {
    assert.match(simulationSummary(report([])), /No rule can restrict yet/);
    assert.match(simulationSummary(report([rule('alert-only')])), /No rule can restrict yet/);
  });

  it('says a restriction would be applied, or held, with its reason', () => {
    const r = rule('big-day', true);
    assert.equal(simulationSummary(report([r], { active: r, reason: 'Credits today reached 200' })), 'A restriction would be applied: Credits today reached 200.');
    assert.match(simulationSummary(report([r], { active: r, reason: 'x', held: true })), /would be held: x\./);
    assert.match(simulationSummary(report([r], { active: r, reason: null })), /applied: big-day\./, 'falls back to the rule id');
  });

  it('says none matches, and notes lifted rules', () => {
    const r = rule('big-day', true);
    assert.equal(simulationSummary(report([r])), '1 rule can restrict, and none matches right now, so nothing would be restricted.');
    assert.match(simulationSummary(report([r, rule('b', true)], { matching: [r] })), /^2 rules can restrict.*\(the ones that do are lifted\)/);
  });
});
