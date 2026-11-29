/**
 * The words of an alert: a readable label and unit for every metric, the title
 * and toast text of a rule, and the stable reason a restriction shows.
 *
 * Pure and webview-safe (no vscode, no Node, no clock).
 *
 * Titles. A rule may carry a `title` (plain text, at most {@link RULE_TITLE_MAX}
 * characters). Without one a readable default comes from the metric:
 *
 *   today.credits -> "Today's credits"        budget.percentOfBudget -> "Monthly budget used"
 *   velocity.creditsPerHour -> "Credits per hour"
 *   model:<id>.cost -> "<id> cost"            repo:<name>.credits -> "<name> credits"
 *
 * Values print with their unit: fractions of a budget as `82%`, credits with
 * thousands separators (`1,250 credits`), costs through `formatMoney` in the
 * snapshot's display currency (its costs are already converted) and the spend
 * rate as `101 credits/hour`.
 *
 * Toast text. A custom rule reads `<title> - now <value>, alert when <op>
 * <threshold>` (an em dash after the title). The four built-in alerts have
 * hand-written sentences, picked by their rule id (see `builtinFlatRules`).
 *
 * The restriction reason is different on purpose: it is the title (or label)
 * plus the CONDITION, never the live value, so it does not change with every
 * snapshot (a changing reason would re-open the popup and re-announce the banner).
 */
import type { FlatAlertMetric, FlatAlertRule } from './contracts';
import { formatCredits, formatMoney } from './format';

/** Longest `title` a rule may have. */
export const RULE_TITLE_MAX = 80;

/** Ids of the built-in rules (the branch cap's id continues with `:<branch>`). */
export const BUILTIN_RULE_IDS = {
  budget80: 'builtin:budget:80',
  budget100: 'builtin:budget:100',
  daily: 'builtin:daily',
  velocity: 'builtin:velocity',
  branchPrefix: 'builtin:branch:',
} as const;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** True for a usable title: plain text (no control characters or line breaks) of at most 80 characters once trimmed. Empty is fine (it means "no title"). */
export function isRuleTitle(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length <= RULE_TITLE_MAX && !CONTROL_CHARS.test(value);
}

/** The title to keep: trimmed, or undefined when it is blank. */
export function normalizeRuleTitle(value: string): string | undefined {
  const title = value.trim();
  return title === '' ? undefined : title;
}

// ── Metric labels and units ──────────────────────────────────────────────────

type Kind = 'percent' | 'credits' | 'cost' | 'rate';

interface MetricText {
  label: string;
  kind: Kind;
}

const FIXED_TEXT: Record<string, MetricText> = {
  'today.credits': { label: "Today's credits", kind: 'credits' },
  'today.cost': { label: "Today's cost", kind: 'cost' },
  'month.credits': { label: 'Credits this month', kind: 'credits' },
  'month.cost': { label: 'Cost this month', kind: 'cost' },
  'budget.percentOfBudget': { label: 'Monthly budget used', kind: 'percent' },
  'budget.percentOfIncluded': { label: 'Included credits used', kind: 'percent' },
  'forecast.projectedCredits': { label: 'Projected credits this month', kind: 'credits' },
  'forecast.projectedCost': { label: 'Projected cost this month', kind: 'cost' },
  'velocity.creditsPerHour': { label: 'Credits per hour', kind: 'rate' },
  'window7d.credits': { label: 'Credits in the last 7 days', kind: 'credits' },
  currentBranchCredits: { label: 'Current branch credits', kind: 'credits' },
};

const KEYED = /^(?:model|repo):([\s\S]+)\.(credits|cost)$/;

function metricText(metric: FlatAlertMetric): MetricText {
  const fixed = Object.prototype.hasOwnProperty.call(FIXED_TEXT, metric) ? FIXED_TEXT[metric] : undefined;
  if (fixed) return fixed;
  // A keyed metric; the rule schema guarantees the shape, so the match is there.
  const [, name, unit] = KEYED.exec(metric)!;
  return { label: `${name!} ${unit!}`, kind: unit === 'cost' ? 'cost' : 'credits' };
}

/** A readable name for the metric: "Today's credits", "gpt-4.1 cost". */
export function metricLabel(metric: FlatAlertMetric): string {
  return metricText(metric).label;
}

/** `shown` credits, singular for exactly one. */
const creditsOf = (shown: string): string => `${shown} ${shown === '1' ? 'credit' : 'credits'}`;
const creditsText = (n: number): string => creditsOf(formatCredits(n));

/** A metric value with its unit; `n/a` when the metric is unavailable. */
export function formatMetricValue(metric: FlatAlertMetric, value: number | undefined, currency = 'USD'): string {
  if (value === undefined) return 'n/a';
  switch (metricText(metric).kind) {
    case 'percent':
      return `${Number((value * 100).toFixed(1))}%`;
    case 'cost':
      return formatMoney(value, currency);
    case 'rate':
      return `${creditsText(value)}/hour`;
    case 'credits':
      return creditsText(value);
  }
}

/** The rule's title: its own, else the metric's label. */
export function flatRuleTitle(rule: Pick<FlatAlertRule, 'metric' | 'title'>): string {
  return rule.title ?? metricLabel(rule.metric);
}

/** `> 80 credits`: the operator and the threshold with its unit. */
function conditionText(rule: Pick<FlatAlertRule, 'metric' | 'op' | 'value'>, currency: string | undefined): string {
  return `${rule.op} ${formatMetricValue(rule.metric, rule.value, currency)}`;
}

/**
 * Why a restriction is on: the rule's title, plus its condition when the
 * title is custom, e.g. "Credits per hour > 100 credits/hour" or
 * "Runaway spend (Credits per hour > 100 credits/hour)". Never the current value.
 */
export function flatRestrictionReason(rule: FlatAlertRule, currency?: string): string {
  const condition = `${metricLabel(rule.metric)} ${conditionText(rule, currency)}`;
  return rule.title === undefined ? condition : `${rule.title} (${condition})`;
}

// ── Toasts ───────────────────────────────────────────────────────────────────

const whole = (n: number): string => creditsOf(Math.round(n).toLocaleString());

/** The hand-written toast of a built-in rule, or undefined for any other rule. */
function builtinToast(rule: FlatAlertRule, current: number | undefined): string | undefined {
  if (current === undefined) return undefined;
  switch (rule.id) {
    case BUILTIN_RULE_IDS.budget80:
      return `You've used ${formatMetricValue(rule.metric, current)} of your monthly budget`;
    case BUILTIN_RULE_IDS.budget100:
      return `Monthly budget exceeded (${formatMetricValue(rule.metric, current)})`;
    case BUILTIN_RULE_IDS.daily:
      return `Daily credit alert: ${whole(current)} used today (limit ${formatCredits(rule.value)})`;
    case BUILTIN_RULE_IDS.velocity:
      return `Spending fast: about ${whole(current)}/hour (limit ${formatCredits(rule.value)})`;
    default:
      return rule.id.startsWith(BUILTIN_RULE_IDS.branchPrefix)
        ? `Branch '${rule.id.slice(BUILTIN_RULE_IDS.branchPrefix.length)}' reached its credit cap (${Math.round(current).toLocaleString()} of ${formatCredits(rule.value)})`
        : undefined;
  }
}

/** The toast text for a rule that fired with this current value (`currency` formats cost metrics). */
export function flatAlertToast(rule: FlatAlertRule, current: number | undefined, currency?: string): string {
  return (
    builtinToast(rule, current) ??
    `${flatRuleTitle(rule)} — now ${formatMetricValue(rule.metric, current, currency)}, alert when ${conditionText(rule, currency)}`
  );
}
