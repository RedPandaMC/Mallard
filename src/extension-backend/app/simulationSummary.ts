import type { RestrictionSimulateReport } from './RestrictionEngine';

/** One sentence on what a dry run found, for the message that goes with the full report. */
export function simulationSummary(report: RestrictionSimulateReport): string {
  const restricting = report.rules.filter((rule) => rule.restrict === true);
  if (restricting.length === 0) {
    return 'No rule can restrict yet, so nothing would be restricted. Add "restrict": true to a rule in mallard.alerts.rules to try one.';
  }
  const { active, reason, held, matching } = report.desired;
  if (active) return `A restriction would be ${held ? 'held' : 'applied'}: ${reason ?? active.id}.`;
  const rules = restricting.length === 1 ? '1 rule can' : `${restricting.length} rules can`;
  return `${rules} restrict, and none matches right now${matching.length > 0 ? ' (the ones that do are lifted)' : ''}, so nothing would be restricted.`;
}
