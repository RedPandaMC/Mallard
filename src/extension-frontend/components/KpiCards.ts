import { Metric, UsageSnapshot } from '../../extension-backend/domain/types';
import { formatCredits, formatMetric, formatMoney, formatTokens } from '../../extension-backend/domain/format';
import { friendlyModelName } from '../../extension-backend/domain/modelName';
import { startOf } from '../../extension-backend/util/time';

export interface KpiCardsHandle {
  update(snapshot: UsageSnapshot, metric: Metric): void;
}

/**
 * The month cards total the month within the selected range, so a range that starts after the 1st
 * (Today, 7 days) is not "this month": say what it is.
 */
export function monthCardLabel(range: { start: number; end: number }): string {
  const monthStart = startOf(range.end - 1, 'month');
  if (range.start <= monthStart) return 'This month';
  return `Since ${new Date(range.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

export function mountKpiCards(el: HTMLElement): KpiCardsHandle {
  el.innerHTML = `
    <div class="wv-kpi-grid" role="list">
      <article class="wv-kpi-card" role="listitem" aria-label="Today">
        <div class="wv-kpi-label">Today</div>
        <div class="wv-kpi-value" id="kpi-today-val">—</div>
        <div class="wv-kpi-sub" id="kpi-today-sub"></div>
      </article>
      <article class="wv-kpi-card" role="listitem" aria-label="Month to date">
        <div class="wv-kpi-label" id="kpi-mtd-label">This month</div>
        <div class="wv-kpi-value" id="kpi-mtd-val">—</div>
        <div class="wv-kpi-sub" id="kpi-mtd-sub"></div>
      </article>
      <article class="wv-kpi-card" role="listitem" aria-label="Projected month-end spend">
        <div class="wv-kpi-label">Projected</div>
        <div class="wv-kpi-value" id="kpi-proj-val">—</div>
        <div class="wv-kpi-sub" id="kpi-proj-sub"></div>
      </article>
      <article class="wv-kpi-card" role="listitem" aria-label="Top model">
        <div class="wv-kpi-label">Top model</div>
        <div class="wv-kpi-value wv-kpi-value--sm" id="kpi-model-val">—</div>
        <div class="wv-kpi-sub" id="kpi-model-sub"></div>
      </article>
    </div>`;

  function q<T extends HTMLElement>(id: string) {
    return el.querySelector<T>(`#${id}`)!;
  }

  const todayVal = q('kpi-today-val');
  const todaySub = q('kpi-today-sub');
  const mtdLabel = q('kpi-mtd-label');
  const mtdVal = q('kpi-mtd-val');
  const mtdSub = q('kpi-mtd-sub');
  const projVal = q('kpi-proj-val');
  const projSub = q('kpi-proj-sub');
  const modelVal = q('kpi-model-val');
  const modelSub = q('kpi-model-sub');

  return {
    update(s: UsageSnapshot, metric: Metric) {
      const { currency, budget, forecast, topModels, today } = s;

      // Today
      todayVal.textContent = formatMetric(
        metric === 'cost' ? today.cost : metric === 'credits' ? today.credits : today.tokens,
        metric,
        currency,
      );
      // The sub-line shows what the headline does not: in Credits mode that is the cost, not the credits again.
      todaySub.textContent = `${metric === 'credits' ? formatMoney(today.cost, currency) : `${formatCredits(today.credits)} cr`} · ${formatTokens(today.tokens)} tok`;

      // MTD. The snapshot carries no month-to-date token total (only today's
      // and a 30-day window), so the Tokens metric has no honest value here —
      // show a dash rather than a number derived from credits.
      const monthLabel = monthCardLabel(s.range);
      mtdLabel.textContent = monthLabel;
      if (metric === 'tokens') {
        mtdVal.textContent = '—';
        mtdVal.title = 'Month-to-date token totals are not available';
        mtdSub.textContent = `${formatCredits(budget.usedCredits)} cr · tokens n/a`;
      } else {
        mtdVal.textContent = formatMetric(
          metric === 'cost' ? budget.usedCost : budget.usedCredits,
          metric,
          currency,
        );
        mtdVal.removeAttribute('title');
        mtdSub.textContent = metric === 'credits' ? formatMoney(budget.usedCost, currency) : `${formatCredits(budget.usedCredits)} cr`;
      }

      // Projected: a month-end figure, so it needs the month's days; a range that starts later cannot give it.
      if (monthLabel !== 'This month') {
        projVal.textContent = '—';
        projSub.textContent = 'Pick This month or longer';
      } else if (forecast.basis === 'insufficient-data') {
        projVal.textContent = '—';
        projSub.textContent = 'Need 3+ days of data';
      } else if (metric === 'tokens') {
        projVal.textContent = '—';
        projSub.textContent = 'tokens n/a';
      } else if (metric === 'credits') {
        projVal.textContent = formatMetric(forecast.projectedCredits, 'credits', currency);
        projSub.textContent = `${formatCredits(forecast.low)} – ${formatCredits(forecast.high)} cr`;
      } else {
        projVal.textContent = formatMoney(forecast.projectedCost, currency);
        const lo = formatMoney(forecast.low * s.pricePerCredit, currency);
        const hi = formatMoney(forecast.high * s.pricePerCredit, currency);
        projSub.textContent = `${lo} – ${hi}`;
      }

      // Top model
      if (topModels.length) {
        const m = topModels[0]!;
        modelVal.textContent = friendlyModelName(m.key);
        modelVal.title = m.key; // the id behind the readable name
        modelSub.textContent = formatMetric(
          metric === 'cost' ? m.cost : metric === 'credits' ? m.credits : m.tokens,
          metric,
          currency,
        );
      } else {
        modelVal.textContent = '—';
        modelVal.removeAttribute('title');
        modelSub.textContent = '';
      }
    },
  };
}
