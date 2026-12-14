/** Turns a `bot_events` row into a sentence. Kinds are logged by the Python bot. */

import { usd } from './format';

type Detail = Record<string, unknown> | null;

const num = (v: unknown) => (typeof v === 'number' ? v : null);
const str = (v: unknown) => (v === undefined || v === null ? '' : String(v));
const lastLine = (v: unknown) => str(v).trim().split('\n').pop() ?? '';

const MESSAGES: Record<string, (d: Record<string, unknown>) => string> = {
  live_fill: (d) => `Filled: ${str(d.side)} ${str(d.volume)} at ${usd(num(d.price), 1)} (${str(d.reason)})`,
  paper_fill: (d) => `Paper fill: ${str(d.side)} ${str(d.volume)} at ${usd(num(d.price), 1)}`,
  legacy_exit_filled: (d) => `Old lot #${str(d.lot_id)} sold at ${usd(num(d.price))}`,
  legacy_sell_placed: (d) => `Sell placed for old lot #${str(d.lot_id)} (${str(d.asset)}) at ${usd(num(d.price))}`,
  legacy_sell_window_exit: (d) => `Sell canceled for old lot #${str(d.lot_id)}: price too far from target`,
  legacy_sell_reprice: (d) => `Sell for old lot #${str(d.lot_id)} re-priced to ${usd(num(d.new_target))}`,
  legacy_target_recomputed: (d) => `Target of old lot #${str(d.lot_id)} changed to ${usd(num(d.new_target))}`,
  legacy_skipped_validate_only: () => 'Old lots skipped: validate-only mode',
  intent_vetoed: (d) => `Buy blocked by ${str(d.veto)} (${usd(num(d.notional))})`,
  drawdown_guard: (d) => `Buys blocked: equity ${usd(num(d.equity))} is more than ${str(d.max_dd_pct)}% below its peak of ${usd(num(d.peak))}`,
  stale_entry_canceled: (d) => `Unfilled buy at ${usd(num(d.price))} canceled`,
  stale_market_data: (d) => `Market data is out of date (latest ${str(d.latest)})`,
  candle_refresh_failed: (d) => `Could not refresh market data: ${str(d.error)}`,
  kill_switch_active: () => 'Kill switch is on: the bot did nothing',
  live_gate_closed_skip_execution: () => 'Live trading is switched off: no orders created',
  live_gate_closed: (d) => `Order #${str(d.order_id)} not sent: live trading is switched off`,
  order_submit_failed: (d) => `Order #${str(d.order_id)} was not accepted: ${str(d.error)}`,
  cancel_failed: (d) => `Could not cancel order #${str(d.order_id)}: ${str(d.error)}`,
  pending_order_recovered: (d) => `Recovered order #${str(d.order_id)} after an interrupted run`,
  pending_order_failed: (d) => `Order #${str(d.order_id)} never reached Kraken`,
  order_missing_on_kraken: (d) => `Order #${str(d.order_id)} is missing on Kraken`,
  partial_sell_canceled: (d) => `Sell #${str(d.order_id)} canceled after a partial fill: lot #${str(d.lot_id)} needs a manual fix`,
  cycle_crashed: (d) => `Run failed: ${lastLine(d.trace)}`,
};

export function describeEvent(kind: string, detail: Detail): string {
  const message = MESSAGES[kind];
  if (message) return message(detail ?? {});
  const name = kind.replaceAll('_', ' ');
  return detail ? `${name}: ${JSON.stringify(detail)}` : name;
}
