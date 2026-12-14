/** Pure calculations behind the bot dashboard (app/page.tsx). */

export interface Lot {
  id: number;
  mode: string;
  strategy: string;
  asset: string;
  volume: number;
  cost_usd: number;
  fee_usd: number;
  proceeds_usd: number | null;
  target_price: number | null;
  state: string;
  opened_at: string;
  closed_at: string | null;
}

/** Current price per Kraken asset code; null when the ticker is unavailable. */
export type Prices = Record<string, number | null>;

/**
 * GitHub cron is best-effort: gaps of nearly 12 hours have happened while the
 * bot was healthy, so anything shorter would raise false alarms.
 */
export const STALE_AFTER_HOURS = 12;

export function hoursSince(ts: string, now: number): number {
  return (now - new Date(ts).getTime()) / 3_600_000;
}

/** Percent the market has to move to reach `target` (negative = below market). */
export function distancePct(target: number | null, price: number | null | undefined): number | null {
  if (!target || !price) return null;
  return (Number(target) / price - 1) * 100;
}

export interface Totals {
  label: string;
  count: number;
  cost: number;
  value: number | null;
  pnl: number | null;
}

function sumTotals(label: string, lots: Lot[], prices: Prices): Totals {
  const cost = lots.reduce((s, l) => s + Number(l.cost_usd) + Number(l.fee_usd), 0);
  const priced = lots.every((l) => prices[l.asset]);
  const value = priced
    ? lots.reduce((s, l) => s + Number(l.volume) * prices[l.asset]!, 0)
    : null;
  return { label, count: lots.length, cost, value, pnl: value === null ? null : value - cost };
}

/** Unsold lots grouped by owner (bot strategy or old lots) and asset. */
export function openTotals(lots: Lot[], prices: Prices): { groups: Totals[]; total: Totals } {
  const open = lots.filter((l) => l.state !== 'closed');
  const grouped = new Map<string, Lot[]>();
  for (const lot of open) {
    const owner = lot.strategy === 'legacy' ? 'Old lots' : lot.strategy;
    const key = `${owner} · ${lot.asset}`;
    grouped.set(key, [...(grouped.get(key) ?? []), lot]);
  }
  return {
    groups: [...grouped.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, group]) => sumTotals(label, group, prices)),
    total: sumTotals('Total', open, prices),
  };
}

export interface MonthRealized {
  month: string;
  bot: number;
  legacy: number;
  total: number;
  cumulative: number;
}

/** Net profit of closed lots per month (UTC), newest first. */
export function realizedByMonth(lots: Lot[]): MonthRealized[] {
  const months = new Map<string, { bot: number; legacy: number }>();
  for (const lot of lots) {
    if (lot.state !== 'closed' || !lot.closed_at) continue;
    const month = new Date(lot.closed_at).toISOString().slice(0, 7);
    const sums = months.get(month) ?? { bot: 0, legacy: 0 };
    // proceeds_usd is already net of the exit fee (bot/executor.py:_apply_fill).
    const gain = Number(lot.proceeds_usd) - Number(lot.cost_usd) - Number(lot.fee_usd);
    sums[lot.strategy === 'legacy' ? 'legacy' : 'bot'] += gain;
    months.set(month, sums);
  }
  let cumulative = 0;
  return [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, { bot, legacy }]) => {
      cumulative += bot + legacy;
      return { month, bot, legacy, total: bot + legacy, cumulative };
    })
    .reverse();
}
