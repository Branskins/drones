import Nav from '@/components/nav';
import Simulator from '@/components/simulator';
import { inferLadder, type Settings, type SimCandle, type StartState } from '@/lib/grid-sim';
import { fetchDailyCandles, fetchPriceData } from '@/lib/kraken';
import { createClient } from '@/lib/supabase/server';

/** Read outside the component body so rendering stays pure for the linter. */
function currentTime(): number {
  return Date.now();
}

/** Same fallbacks as bot/risk.py, bot/run.py and bot/strategies.py. */
function liveSettings(config: Map<string, unknown>): Settings {
  const grid = (config.get('grid') ?? {}) as Record<string, unknown>;
  const num = (value: unknown, fallback: number) => Number(value ?? fallback);
  return {
    budget_usd: num(config.get('budget_usd'), 500),
    batch_usd: num(config.get('batch_usd'), 50),
    step_pct: num(grid.step_pct, 4),
    band_pct: num(grid.band_pct, 25),
    recenter_pct: num(grid.recenter_pct, 0),
    min_net_pct: num(grid.min_net_pct, 0.5),
    extend_below: grid.extend_below === true,
    top_up: grid.top_up === true,
    max_open_lots: num(config.get('max_open_lots'), 10),
    max_orders_per_day: num(config.get('max_orders_per_day'), 12),
    max_drawdown_pct: num(config.get('max_drawdown_pct'), 100),
    fee_maker_pct: num(config.get('fee_maker_pct'), 0.25),
  };
}

export default async function SimulatorPage() {
  const supabase = await createClient();
  const [configRes, lotRes, orderRes, rungRes, snapshotRes, candles, btc] = await Promise.all([
    supabase.from('strategy_config').select('key,value'),
    supabase.from('lots').select().eq('mode', 'live').eq('strategy', 'grid'),
    supabase
      .from('orders')
      .select()
      .eq('mode', 'live')
      .eq('strategy', 'grid')
      .in('state', ['pending', 'submitted', 'open']),
    // For bot/run.py:infer_ladder, when the ladder has no record yet.
    supabase
      .from('orders')
      .select()
      .eq('mode', 'live')
      .eq('strategy', 'grid')
      .eq('side', 'buy')
      .eq('reason', 'grid:rung')
      .order('id', { ascending: false })
      .limit(100),
    // Deliberately the same query as bot/risk.py:peak_equity, including its lack
    // of paging, so the drawdown guard starts from the peak the bot itself sees.
    supabase.from('equity_snapshots').select('cash_usd,inventory_value_usd').eq('mode', 'live'),
    fetchDailyCandles().catch((): SimCandle[] => []),
    fetchPriceData()
      .then((t) => t.btc.lastPrice)
      .catch(() => null),
  ]);

  const error = [configRes, lotRes, orderRes, rungRes, snapshotRes].find((r) => r.error)?.error?.message;
  const price = btc ?? candles.at(-1)?.close;
  const problem =
    (error && `Could not read the bot data: ${error}`) ||
    (!configRes.data?.length &&
      'No bot settings are visible. This login may not be allowed to read strategy_config.') ||
    (candles.length === 0 && 'Could not load BTC prices from Kraken. Try again in a minute.');

  if (problem || !price) {
    return (
      <div>
        <Nav />
        <p role="alert" className="m-4 rounded-md border-2 border-red-700 p-3">
          {problem}
        </p>
      </div>
    );
  }

  const config = new Map((configRes.data ?? []).map((r) => [r.key as string, r.value as unknown]));
  const lots = lotRes.data ?? [];
  const settings = liveSettings(config);
  // As in bot/run.py:hydrate_ladder.
  const recorded = config.get('grid_ladder_live') as StartState['ladder'] & { pair?: string };
  const pair = config.get('pair') ?? 'XBTUSD';
  const ladder =
    recorded?.pair === pair
      ? recorded
      : inferLadder(
          (rungRes.data ?? [])
            .filter((o) => o.pair === pair)
            .map((o) => ({
              price: Number(o.price),
              state: o.state,
              created: Date.parse(o.created_at),
            })),
          settings.step_pct,
          settings.band_pct,
        );
  const start: StartState = {
    ladder,
    lots: lots
      .filter((l) => l.state !== 'closed')
      .map((l) => ({
        id: l.id,
        volume: Number(l.volume),
        cost: Number(l.cost_usd),
        fee: Number(l.fee_usd),
      })),
    orders: (orderRes.data ?? []).map((o) => ({
      side: o.side,
      price: Number(o.price),
      volume: Number(o.volume),
      lotId: o.lot_id,
    })),
    realized: lots
      .filter((l) => l.state === 'closed')
      .reduce((s, l) => s + Number(l.proceeds_usd) - Number(l.cost_usd) - Number(l.fee_usd), 0),
    peakEquity: Math.max(
      0,
      ...(snapshotRes.data ?? []).map((r) => Number(r.cash_usd) + Number(r.inventory_value_usd)),
    ),
  };

  return (
    <div>
      <Nav />
      {config.get('active_strategy') !== 'grid' && (
        <p role="alert" className="mx-4 mb-4 rounded-md border border-amber-600 p-3">
          The bot is set to {String(config.get('active_strategy'))}. This page only simulates the
          grid strategy.
        </p>
      )}
      <Simulator
        live={settings}
        start={start}
        history={candles}
        price={price}
        now={currentTime()}
      />
    </div>
  );
}
