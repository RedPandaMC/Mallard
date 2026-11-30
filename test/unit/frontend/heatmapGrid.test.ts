import { strict as assert } from 'assert';
import { buildSnapshot } from '../snapshotFixture';
import { makeEvent } from '../helpers';
import { mountHeatmap, summarize } from '../../../src/extension-frontend/charts/heatmap';

function snapshotAt(now: number, events: Parameters<typeof makeEvent>[0][]) {
  return buildSnapshot(
    events.map((e) => makeEvent(e)),
    {
      now, currency: 'USD', pricePerCredit: 0.04, monthlyBudget: 50, includedCredits: 300,
      filter: {}, source: 'local', status: { kind: 'ok' }, authStatus: 'signed-out',
    },
  );
}

describe('heatmap — GitHub-style DOM grid', () => {
  it('renders one cell per day, hides entirely when there is no data', () => {
    const now = Date.now();
    const el = document.createElement('div');
    document.body.appendChild(el);
    const h = mountHeatmap(el);

    h.update(snapshotAt(now, []));
    assert.equal(el.style.display, 'none', 'hidden with no data');
    assert.equal(el.querySelectorAll('.wv-heatmap-cell').length, 0);

    el.remove();
  });

  it('shows the grid, buckets the highest day as the peak color, and renders a legend', () => {
    const now = Date.now();
    const el = document.createElement('div');
    document.body.appendChild(el);
    const h = mountHeatmap(el);

    h.update(snapshotAt(now, [
      { ts: now, credits: 100 },
      { ts: now - 24 * 3600_000, credits: 10 },
    ]));

    assert.notEqual(el.style.display, 'none');
    const cells = el.querySelectorAll<HTMLElement>('.wv-heatmap-cell:not(.wv-heatmap-legend-swatch)');
    assert.equal(cells.length, 52 * 7 + 1, 'one cell per day in the 52-week window');

    // The last cell (today) carries the highest value → peak bucket.
    const lastCell = cells[cells.length - 1]!;
    assert.ok(lastCell.className.includes('wv-heatmap-cell--4'), 'peak day gets the strongest bucket');

    // At least one month label is rendered across a 52-week span.
    assert.ok(el.querySelectorAll('.wv-heatmap-month-label').length >= 1);

    // Legend: Less <5 swatches> More
    const legend = el.querySelector('.wv-heatmap-legend')!;
    assert.equal(legend.textContent!.includes('Less'), true);
    assert.equal(legend.textContent!.includes('More'), true);
    assert.equal(legend.querySelectorAll('.wv-heatmap-legend-swatch').length, 5);

    el.remove();
  });

  it('gives every day a title with its date and credits for a native tooltip', () => {
    const now = Date.now();
    const el = document.createElement('div');
    document.body.appendChild(el);
    const h = mountHeatmap(el);
    h.update(snapshotAt(now, [{ ts: now, credits: 42 }]));

    const cells = el.querySelectorAll<HTMLElement>('.wv-heatmap-cell:not(.wv-heatmap-legend-swatch)');
    const withTitle = [...cells].filter((c) => c.title.includes('cr'));
    assert.ok(withTitle.length > 0);

    el.remove();
  });

  it('reinit() and resize() are safe no-ops (colors follow CSS vars, not a stale chart instance)', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const h = mountHeatmap(el);
    assert.doesNotThrow(() => h.reinit());
    assert.doesNotThrow(() => h.resize());
    el.remove();
  });

  describe('scroll position', () => {
    // jsdom does no layout: stand in for a grid 900 px wide in a 300 px panel, and keep the scroll offset.
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    const saved = ['scrollWidth', 'clientWidth', 'scrollLeft'].map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const);
    const offsets = new WeakMap<object, number>();
    beforeEach(() => {
      Object.defineProperty(proto, 'scrollWidth', { configurable: true, get: () => 900 });
      Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => 300 });
      Object.defineProperty(proto, 'scrollLeft', {
        configurable: true,
        get(this: object) { return offsets.get(this) ?? 0; },
        set(this: object, v: number) { offsets.set(this, v); },
      });
    });
    afterEach(() => {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(proto, k, d);
        else delete proto[k];
      }
    });

    const scrollOf = (el: HTMLElement): HTMLElement => el.querySelector<HTMLElement>('.wv-heatmap-scroll')!;

    it('opens on the newest week, not the oldest', () => {
      const now = Date.now();
      const el = document.createElement('div');
      document.body.appendChild(el);
      mountHeatmap(el).update(snapshotAt(now, [{ ts: now, credits: 100 }]));
      assert.equal(scrollOf(el).scrollLeft, 900);
      el.remove();
    });

    it('a live re-render keeps a reader who scrolled back where they were, and follows one who is at the end', () => {
      const now = Date.now();
      const el = document.createElement('div');
      document.body.appendChild(el);
      const h = mountHeatmap(el);
      const snap = snapshotAt(now, [{ ts: now, credits: 100 }]);
      h.update(snap);
      scrollOf(el).scrollLeft = 120; // scrolled back to look at earlier weeks
      h.update(snap);
      assert.equal(scrollOf(el).scrollLeft, 120);
      scrollOf(el).scrollLeft = 600; // 600 + 300 is the end of 900
      h.update(snap);
      assert.equal(scrollOf(el).scrollLeft, 900, 'at the end stays at the end');
      el.remove();
    });
  });

  describe('square cells', () => {
    // jsdom does no layout: stand in for a panel of a given size.
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    const saved = ['clientWidth', 'clientHeight'].map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const);
    let size = { w: 0, h: 0 };
    beforeEach(() => {
      Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => size.w });
      Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => size.h });
    });
    afterEach(() => {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(proto, k, d);
        else delete proto[k];
      }
    });

    const cellOf = (el: HTMLElement): string => el.style.getPropertyValue('--hm-cell');
    const mount = (): { el: HTMLElement; h: ReturnType<typeof mountHeatmap> } => {
      const now = Date.now();
      const el = document.createElement('div');
      document.body.appendChild(el);
      const h = mountHeatmap(el);
      h.update(snapshotAt(now, [{ ts: now, credits: 100 }]));
      return { el, h };
    };

    it('one side length drives every column and row, so cells are square whatever the panel', () => {
      const { el } = mount();
      const grid = el.querySelector<HTMLElement>('.wv-heatmap-grid')!;
      assert.match(grid.style.gridTemplateColumns, /^repeat\(\d+, var\(--hm-cell\)\)$/);
      assert.equal(grid.style.gridTemplateRows, 'repeat(7, var(--hm-cell))');
      assert.equal(cellOf(el), '11px', 'a panel with no measurable size gets the default side');
      el.remove();
    });

    it('takes the largest side that fits the panel\'s height, however wide it is, so the grid fills the panel', () => {
      const { el, h } = mount();
      const side = (w: number, hgt: number): string => { size = { w, h: hgt }; h.resize(); return cellOf(el); };
      // seven rows, six 3 px gaps and the month row and legend (32 px) must fit the height: floor((259 - 32 - 18) / 7)
      assert.equal(side(676, 259), '26px', 'the default panel: capped at the largest side');
      assert.equal(side(240, 259), '26px', 'width does not shrink the cells; the weeks scroll instead');
      assert.equal(side(3000, 150), '14px', 'height is the limit: floor((150 - 32 - 18) / 7)');
      assert.equal(side(3000, 100), '9px', 'a short panel cannot go below the minimum');
      el.remove();
    });
  });

  it('summarises the squares: active days and the busiest day', () => {
    assert.equal(summarize([]), '');
    assert.equal(summarize([{ date: '2026-11-01', value: 0 }]), '');
    assert.equal(summarize([{ date: '2026-11-01', value: 0 }, { date: '2026-11-27', value: 655.4 }]), '1 active day \u00b7 busiest Nov 27 (655.4 cr)');
    assert.match(summarize([{ date: '2026-03-02', value: 5 }, { date: '2026-03-03', value: 9 }, { date: '2026-03-04', value: 9 }]), /^3 active days \u00b7 busiest Mar 3 \(9 cr\)$/);
  });
});
