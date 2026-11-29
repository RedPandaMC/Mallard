import { strict as assert } from 'assert';
import {
  BUILTIN_RULE_IDS,
  flatAlertToast,
  flatRestrictionReason,
  flatRuleTitle,
  formatMetricValue,
  isRuleTitle,
  metricLabel,
  normalizeRuleTitle,
} from '../../src/extension-backend/domain/alertText';
import { builtinFlatRules } from '../../src/extension-backend/domain/flatAlerts';
import { formatMoney } from '../../src/extension-backend/domain/format';
import { FIXED_FLAT_METRICS } from '../../src/extension-backend/domain/flatAlerts';
import { flatRule } from './flatAlertsFixture';

describe('alert text — metric labels and values', () => {
  it('has a readable label for every fixed metric', () => {
    assert.deepEqual(
      FIXED_FLAT_METRICS.map((m) => metricLabel(m)),
      [
        "Today's credits",
        "Today's cost",
        'Credits this month',
        'Cost this month',
        'Monthly budget used',
        'Included credits used',
        'Projected credits this month',
        'Projected cost this month',
        'Credits per hour',
        'Credits in the last 7 days',
        'Current branch credits',
      ],
    );
  });

  it('labels a model or repo metric with its name, dots and all', () => {
    assert.equal(metricLabel('model:gpt-4.1.cost'), 'gpt-4.1 cost');
    assert.equal(metricLabel('model:claude-sonnet-4-5-20250929.credits'), 'claude-sonnet-4-5-20250929 credits');
    assert.equal(metricLabel('repo:foo.js.credits'), 'foo.js credits');
    assert.equal(metricLabel('repo:my repo.cost'), 'my repo cost');
  });

  it('prints percent, credits, rate and cost values with their units', () => {
    assert.equal(formatMetricValue('budget.percentOfBudget', 0.82), '82%');
    assert.equal(formatMetricValue('budget.percentOfIncluded', 1.2346), '123.5%');
    assert.equal(formatMetricValue('budget.percentOfBudget', 0), '0%');
    assert.equal(formatMetricValue('today.credits', 1250), `${(1250).toLocaleString()} credits`);
    assert.equal(formatMetricValue('today.credits', 1), '1 credit');
    assert.equal(formatMetricValue('today.credits', 0.04), '0 credits');
    assert.equal(formatMetricValue('velocity.creditsPerHour', 101.14), '101.1 credits/hour');
    assert.equal(formatMetricValue('velocity.creditsPerHour', 1), '1 credit/hour');
    assert.equal(formatMetricValue('today.cost', 2.5), formatMoney(2.5, 'USD'));
    assert.equal(formatMetricValue('model:x.cost', 2.5, 'EUR'), formatMoney(2.5, 'EUR'));
    assert.equal(formatMetricValue('repo:x.credits', 3), '3 credits');
    assert.equal(formatMetricValue('today.cost', undefined), 'n/a');
  });
});

describe('alert text — titles', () => {
  it('uses the rule title, else the metric label', () => {
    assert.equal(flatRuleTitle(flatRule({ metric: 'budget.percentOfBudget' })), 'Monthly budget used');
    assert.equal(flatRuleTitle(flatRule({ metric: 'budget.percentOfBudget', title: 'Budget watch' })), 'Budget watch');
  });

  it('accepts plain text of at most 80 characters (blank is fine) and rejects the rest', () => {
    for (const ok of ['', '  ', 'Big day', 'x'.repeat(80), `  ${'x'.repeat(80)}  `, 'Émoji ok 🦆']) assert.equal(isRuleTitle(ok), true, ok);
    for (const bad of ['x'.repeat(81), 'a\nb', 'a\tb', 'a\u0000b', 'a b', 5, null, undefined]) assert.equal(isRuleTitle(bad), false, String(bad));
  });

  it('normalizes by trimming, and a blank title becomes none', () => {
    assert.equal(normalizeRuleTitle('  Big day '), 'Big day');
    assert.equal(normalizeRuleTitle('   '), undefined);
  });
});

describe('alert text — restriction reasons', () => {
  it('is the label and the condition, and with a title the title first; never the current value', () => {
    const rule = flatRule({ metric: 'today.credits', op: '>', value: 150 });
    assert.equal(flatRestrictionReason(rule), "Today's credits > 150 credits");
    assert.equal(flatRestrictionReason({ ...rule, title: 'Heavy day' }), "Heavy day (Today's credits > 150 credits)");
    assert.equal(flatRestrictionReason(flatRule({ metric: 'budget.percentOfBudget', op: '>=', value: 1 })), 'Monthly budget used >= 100%');
    assert.equal(flatRestrictionReason(flatRule({ metric: 'today.cost', op: '>', value: 10 }), 'EUR'), `Today's cost > ${formatMoney(10, 'EUR')}`);
  });
});

describe('alert text — toasts', () => {
  const cfg = {
    monthlyBudget: 100,
    dailyCreditAlert: 50,
    alerts: { velocityEnabled: true, velocityCreditsPerHour: 100 },
    branchBudgets: { 'feature/x': 200 },
  };
  const rule = (id: string) => builtinFlatRules(cfg, 'feature/x').find((r) => r.id === id)!;

  it('says the hand-written sentence for each built-in alert', () => {
    assert.equal(flatAlertToast(rule(BUILTIN_RULE_IDS.budget80), 0.82), "You've used 82% of your monthly budget");
    assert.equal(flatAlertToast(rule(BUILTIN_RULE_IDS.budget100), 1.05), 'Monthly budget exceeded (105%)');
    assert.equal(flatAlertToast(rule(BUILTIN_RULE_IDS.daily), 52.4), 'Daily credit alert: 52 credits used today (limit 50)');
    assert.equal(flatAlertToast(rule(BUILTIN_RULE_IDS.velocity), 100.6), 'Spending fast: about 101 credits/hour (limit 100)');
    assert.equal(flatAlertToast(rule(`${BUILTIN_RULE_IDS.branchPrefix}feature/x`), 210), "Branch 'feature/x' reached its credit cap (210 of 200)");
    assert.equal(flatAlertToast({ ...rule(BUILTIN_RULE_IDS.daily), value: 1 }, 1), 'Daily credit alert: 1 credit used today (limit 1)');
  });

  it('falls back to the generic text for a built-in without a reading, and for any other id', () => {
    assert.equal(flatAlertToast(rule(BUILTIN_RULE_IDS.daily), undefined), "Daily credit alert — now n/a, alert when >= 50 credits");
    assert.equal(flatAlertToast({ ...rule(BUILTIN_RULE_IDS.daily), id: 'builtin:other' }, 60), 'Daily credit alert — now 60 credits, alert when >= 50 credits');
  });

  it('titles the built-in rules, shortening a very long branch name to 80 characters', () => {
    assert.deepEqual(
      builtinFlatRules(cfg, 'feature/x').map((r) => r.title),
      ['Monthly budget: 80% used', 'Monthly budget exceeded', 'Daily credit alert', 'Spending fast', "Branch 'feature/x' credit cap"],
    );
    const long = 'b'.repeat(120);
    const title = builtinFlatRules({ ...cfg, branchBudgets: { [long]: 5 } }, long).find((r) => r.id.startsWith('builtin:branch:'))!.title!;
    assert.ok(title.length <= 80, String(title.length));
    assert.ok(title.startsWith("Branch 'bbbb") && title.endsWith("…' credit cap"));
  });
});
