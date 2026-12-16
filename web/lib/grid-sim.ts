/**
 * Grid strategy simulator for /simulator. Pure functions, no I/O.
 *
 * This is a TypeScript port of bot/strategies.py:Grid, bot/risk.py and the fill
 * rules of backtest/engine.py. Change those files and this one together.
 */

/** Cash headroom so a batch-sized buy plus its fee fits (strategies.py:FEE_HEADROOM). */
const FEE_HEADROOM = 1.01;

export interface Settings {
  budget_usd: number;
  batch_usd: number;
  step_pct: number;
  band_pct: number;
  /** 0 turns recentering off, as in the bot. */
  recenter_pct: number;
  min_net_pct: number;
  extend_below: boolean;
  max_open_lots: number;
  max_orders_per_day: number;
  max_drawdown_pct: number;
  fee_maker_pct: number;
}

export interface SimCandle {
  /** Milliseconds since the epoch. */
  ts: number;
  high: number;
  low: number;
  close: number;
}

export interface StartLot {
  id: number;
  volume: number;
  cost: number;
  fee: number;
}

export interface StartOrder {
  side: 'buy' | 'sell';
  price: number;
  volume: number;
  lotId: number | null;
}

export interface StartState {
  lots: StartLot[];
  orders: StartOrder[];
  realized: number;
  peakEquity: number;
}

export const EMPTY_START: StartState = { lots: [], orders: [], realized: 0, peakEquity: 0 };

interface Order extends StartOrder {
  placedIdx: number;
}

export interface SimFill {
  idx: number;
  side: 'buy' | 'sell';
  price: number;
}

export type Veto = 'drawdown' | 'budget' | 'max_lots' | 'max_orders';

export interface SimResult {
  /** Profit or loss since the start, one value per candle. */
  pnl: number[];
  fills: SimFill[];
  /** Buy prices placed on the first candle, highest first. */
  firstBuys: number[];
  profit: number;
  realized: number;
  fees: number;
  roundTrips: number;
  maxDeployed: number;
  /** Deepest fall of equity below its peak, in percent. */
  maxDrawdownPct: number;
  /** Days on which the drawdown guard was blocking new ladders. */
  guardDays: number;
  vetoes: Record<Veto, number>;
  openLots: number;
  openBuys: number;
}

/** `startPrice` values the starting lots, so profit counts from that moment. */
export function simulate(
  s: Settings,
  candles: SimCandle[],
  start: StartState,
  startPrice: number,
): SimResult {
  const step = s.step_pct / 100;
  const feeRate = s.fee_maker_pct / 100;

  let lots = start.lots.map((l) => ({ ...l }));
  let orders: Order[] = start.orders.map((o) => ({ ...o, placedIdx: -1 }));
  let nextLotId = Math.max(0, ...lots.map((l) => l.id)) + 1;
  let cash = s.budget_usd - lots.reduce((sum, l) => sum + l.cost + l.fee, 0) + start.realized;
  let realized = 0;
  let fees = 0;
  let roundTrips = 0;
  let ordersToday = 0;

  const deployed = () => lots.reduce((sum, l) => sum + l.cost + l.fee, 0);
  const equityAt = (price: number) => cash + lots.reduce((sum, l) => sum + l.volume, 0) * price;
  const reservedBuys = () =>
    orders.reduce((sum, o) => (o.side === 'buy' ? sum + o.volume * o.price : sum), 0);

  const startEquity = equityAt(startPrice);
  let peak = Math.max(start.peakEquity, startEquity);

  const buyOrder = (price: number, placedIdx: number): Order => ({
    side: 'buy',
    price,
    volume: s.batch_usd / FEE_HEADROOM / price,
    lotId: null,
    placedIdx,
  });

  const ladder = (anchor: number, maxNotional: number, idx: number): Order[] => {
    const maxRungs = Math.floor(maxNotional / s.batch_usd);
    const rungs: Order[] = [];
    let price = anchor;
    while (rungs.length < maxRungs) {
      price *= 1 - step;
      if (price < anchor * (1 - s.band_pct / 100)) break;
      rungs.push(buyOrder(price, idx));
    }
    return rungs;
  };

  /** The order that follows a fill. The bot sends these without risk checks. */
  const execute = (order: Order, idx: number): Order | null => {
    const notional = order.volume * order.price;
    const fee = notional * feeRate;
    if (order.side === 'buy') {
      const lot = { id: nextLotId++, volume: order.volume, cost: notional, fee };
      lots.push(lot);
      cash -= notional + fee;
      fees += fee;
      const breakeven = (notional + fee) / (order.volume * (1 - feeRate));
      const price = Math.max(order.price * (1 + step), breakeven * (1 + s.min_net_pct / 100));
      return { side: 'sell', price, volume: order.volume, lotId: lot.id, placedIdx: idx };
    }
    const lot = lots.find((l) => l.id === order.lotId);
    if (!lot) return null;
    lots = lots.filter((l) => l !== lot);
    cash += notional - fee;
    fees += fee;
    realized += notional - fee - lot.cost - lot.fee;
    roundTrips += 1;
    return buyOrder(lot.cost / lot.volume, idx);
  };

  /** Grid.on_candle: which new buys the strategy wants today. */
  const decide = (close: number, idx: number): Order[] => {
    if (orders.length === 0 && lots.length === 0) return ladder(close, s.budget_usd, idx);

    const rungs = orders.filter((o) => o.side === 'buy');
    if (rungs.length === 0) {
      const lowest = Math.min(...lots.map((l) => l.cost / l.volume));
      if (!s.extend_below || close >= lowest * (1 - step)) return [];
      return ladder(close, Math.min(cash, s.budget_usd - deployed()), idx);
    }
    if (!s.recenter_pct) return [];
    const anchor = Math.max(...rungs.map((o) => o.price)) / (1 - step);
    if (close <= anchor * (1 + s.recenter_pct / 100)) return [];
    orders = orders.filter((o) => o.side !== 'buy');
    return ladder(close, cash, idx);
  };

  const result: SimResult = {
    pnl: [],
    fills: [],
    firstBuys: [],
    profit: 0,
    realized: 0,
    fees: 0,
    roundTrips: 0,
    maxDeployed: deployed(),
    maxDrawdownPct: 0,
    guardDays: 0,
    vetoes: { drawdown: 0, budget: 0, max_lots: 0, max_orders: 0 },
    openLots: 0,
    openBuys: 0,
  };

  candles.forEach((candle, idx) => {
    ordersToday = 0;

    // Fills: an order is eligible from the candle after the one that placed it.
    for (const order of [...orders]) {
      if (order.placedIdx >= idx) continue;
      const hit = order.side === 'buy' ? candle.low <= order.price : candle.high >= order.price;
      if (!hit) continue;
      const next = execute(order, idx);
      orders = orders.filter((o) => o !== order);
      result.fills.push({ idx, side: order.side, price: order.price });
      if (next) {
        orders.push(next);
        ordersToday += 1;
      }
    }

    const wanted = decide(candle.close, idx);

    // Guardrails (risk.filter_intents).
    const equity = equityAt(candle.close);
    peak = Math.max(peak, equity);
    const guardOn = equity < peak * (1 - s.max_drawdown_pct / 100);
    if (guardOn) result.guardDays += 1;
    let reserved = reservedBuys();
    const already = deployed();
    let placed = 0;
    for (const order of wanted) {
      const notional = order.volume * order.price;
      let veto: Veto | null = null;
      if (guardOn) veto = 'drawdown';
      else if (already + reserved + notional > s.budget_usd * 1.001) veto = 'budget';
      else if (lots.length >= s.max_open_lots) veto = 'max_lots';
      else if (ordersToday + placed >= s.max_orders_per_day) veto = 'max_orders';
      if (veto) {
        result.vetoes[veto] += 1;
        continue;
      }
      orders.push(order);
      reserved += notional;
      placed += 1;
      if (idx === 0) result.firstBuys.push(order.price);
    }

    result.pnl.push(equity - startEquity);
    result.maxDeployed = Math.max(result.maxDeployed, already);
    result.maxDrawdownPct = Math.max(result.maxDrawdownPct, (1 - equity / peak) * 100);
  });

  result.profit = result.pnl.at(-1) ?? 0;
  result.realized = realized;
  result.fees = fees;
  result.roundTrips = roundTrips;
  result.openLots = lots.length;
  result.openBuys = orders.filter((o) => o.side === 'buy').length;
  return result;
}

/** Small seeded generator (mulberry32), so a path can be reproduced from its number. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A made-up daily price path from `from` to exactly `to`, with random daily
 * swings of about `dailySwingPct` on the way.
 */
export function randomPath(opts: {
  from: number;
  to: number;
  days: number;
  dailySwingPct: number;
  seed: number;
  startTs: number;
}): SimCandle[] {
  const random = seededRandom(opts.seed);
  const normal = () =>
    Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const swing = opts.dailySwingPct / 100;

  const walk = [0];
  for (let i = 1; i <= opts.days; i++) walk.push(walk[i - 1] + normal());
  const drift = Math.log(opts.to / opts.from);

  let previous = opts.from;
  return Array.from({ length: opts.days }, (_, i) => {
    const t = (i + 1) / opts.days;
    const close = opts.from * Math.exp(drift * t + swing * (walk[i + 1] - t * walk[opts.days]));
    const high = Math.max(previous, close) * Math.exp(Math.abs(normal()) * swing * 0.5);
    const low = Math.min(previous, close) * Math.exp(-Math.abs(normal()) * swing * 0.5);
    previous = close;
    return { ts: opts.startTs + (i + 1) * 86_400_000, high, low, close };
  });
}

/** Typical daily move of the close, in percent (standard deviation of log returns). */
export function dailySwingPct(candles: SimCandle[]): number {
  const moves = candles.slice(1).map((c, i) => Math.log(c.close / candles[i].close));
  if (moves.length < 2) return 2.5;
  const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
  return 100 * Math.sqrt(moves.reduce((a, m) => a + (m - mean) ** 2, 0) / (moves.length - 1));
}

/** Value at fraction `q` of the sorted list (nearest rank). */
export function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.round(q * (sorted.length - 1))];
}
