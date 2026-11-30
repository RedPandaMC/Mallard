/**
 * Usage by weekday — credits as seven plain bars, Monday first, so the weekly rhythm
 * (heavy weekdays, light weekends) reads at a glance. (A radial bar chart used to draw
 * this; angles and arc lengths are far harder to compare than bar heights.)
 * weekdayBreakdown is pre-computed on the host (Sun=0 … Sat=6);
 * the chart displays Mon=0 … Sun=6 for readability.
 */
import type { TooltipComponentOption } from './echarts';
import { readTheme } from '../theme';
import { UsageSnapshot } from '../../extension-backend/domain/types';
import { formatCredits } from '../../extension-backend/domain/format';
import { ChartComponent } from './ChartComponent';
import { escapeHtml } from '../escapeHtml';

export interface WeekdayBarsHandle {
  update(snapshot: UsageSnapshot): void;
  resize(): void;
  reinit(): void;
}

// Display order: Mon=0 … Sun=6 (i.e. rotate stored Sun=0 array by one position right)
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

class WeekdayBarsChart extends ChartComponent {
  protected hasData(s: UsageSnapshot): boolean {
    return s.chartData.weekdayBreakdown.totals.some((v) => v > 0);
  }

  protected buildOption(s: UsageSnapshot): object {
    const { totals, peak, peakWeekday } = s.chartData.weekdayBreakdown;
    const t = readTheme();

    // Rotate from Sun=0 storage to Mon=0 display: displayIdx → storedIdx = (displayIdx + 1) % 7
    const displayData = DAYS.map((_, displayIdx) => {
      const storedIdx = (displayIdx + 1) % 7;
      return Math.round(totals[storedIdx] ?? 0);
    });

    // The host's explicit busiest weekday (Sun=0), null when the week has no
    // activity — then nothing is highlighted. `peak` alone can't say that: it is
    // 0 (Sunday) for an all-zero week. Hosts that don't send peakWeekday fall back to it.
    const storedPeak = peakWeekday === undefined ? (totals.some((v) => v > 0) ? peak : null) : peakWeekday;
    // Convert stored peak (Sun=0) to display index (Mon=0): (peak + 6) % 7; -1 = no highlight.
    const displayPeak = storedPeak === null ? -1 : (storedPeak + 6) % 7;

    const data = displayData.map((v, i) => ({
      value: v,
      itemStyle: {
        color: i === displayPeak ? t.accent : (t.series[3] ?? t.muted),
        borderColor: t.border,
        borderWidth: t.highContrast ? 1 : 0,
      },
    }));

    return {
      animation: false,
      tooltip: {
        trigger: 'item',
        formatter(p: TooltipComponentOption) {
          const item = p as unknown as { name: string; value: number };
          return `${escapeHtml(item.name)}<br/>${formatCredits(item.value)} cr`;
        },
      },
      grid: { left: 40, right: 8, top: 12, bottom: 22 },
      xAxis: {
        type: 'category',
        data: DAYS,
        axisTick: { show: false },
        axisLabel: { fontSize: 10, interval: 0 },
      },
      yAxis: {
        type: 'value',
        axisLabel: { fontSize: 10, formatter: (v: number) => formatCredits(v) },
        splitLine: { lineStyle: { color: t.border, opacity: 0.4 } },
      },
      series: [
        {
          type: 'bar',
          data,
          barMaxWidth: 28,
        },
      ],
    };
  }
}

export function mountWeekdayBars(el: HTMLElement): WeekdayBarsHandle {
  return new WeekdayBarsChart(el);
}
