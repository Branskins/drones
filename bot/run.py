"""The bot's stateless cycle — run by GitHub Actions cron (or manually):

    python -m bot.run

Each run: refresh data -> reconcile fills -> guardrails -> strategy decision
-> execute -> snapshot. Mode comes from strategy_config ('off' | 'paper' |
'live'); paper mode never touches Kraken's private API.

Live mode: reconciliation (read-only private calls) always runs, but new
orders are only created while the double gate is open (env ALLOW_LIVE=1 AND
config confirm_live=true), and AddOrder carries validate=true until
live_validate_only is set false. Legacy lot exits (bot/legacy.py) activate
with the same gate.
"""

import math
import sys
import traceback
from datetime import datetime, timedelta, timezone

from bot import data, db, executor, legacy, monitor, risk, ticker
from bot.models import Candle, FeeModel, Lot
from bot.strategies import REGISTRY, maybe_resting


def hydrate_strategy(sb, strategy, *, mode: str, candles, config: dict) -> None:
    name = strategy.name
    rows = (sb.table('orders').select('created_at')
            .eq('mode', mode).eq('strategy', name).eq('side', 'buy')
            .neq('state', 'failed')
            .order('created_at', desc=True).limit(1).execute().data)
    state: dict = {}
    if rows:
        state['last_entry_ts'] = datetime.fromisoformat(rows[0]['created_at'])
    sma_days = int(config.get('sma_days', 30))
    state['closes'] = list(candles['close'].tail(sma_days))
    # "Initialized" means the strategy currently has something working in the
    # market: a live order or an open lot. Terminal orders (canceled/failed/
    # filled) do NOT count — otherwise a run that only produced canceled
    # orders (e.g. a validate-only smoke test) would leave the grid believing
    # its ladder exists, and it would never place rungs again.
    live_orders = (sb.table('orders').select('id').eq('mode', mode)
                   .eq('strategy', name)
                   .in_('state', ['pending', 'submitted', 'open'])
                   .limit(1).execute().data)
    open_lots = (sb.table('lots').select('id').eq('mode', mode)
                 .eq('strategy', name).neq('state', 'closed')
                 .limit(1).execute().data)
    state['initialized'] = bool(live_orders or open_lots)
    state['peak_equity'] = risk.peak_equity(sb, mode)
    strategy.hydrate(**state)


def infer_ladder(sb, *, mode: str, pair: str, step_pct: float,
                 band_pct: float) -> dict | None:
    """Rebuild the record of a ladder laid before it was recorded, from its
    'grid:rung' orders. Rejected and filled rungs have rows too, so the highest
    one is the top rung. None if the rows do not make one standing ladder."""
    rows = (sb.table('orders').select('price,state,created_at')
            .eq('mode', mode).eq('strategy', 'grid').eq('pair', pair)
            .eq('side', 'buy').eq('reason', 'grid:rung')
            .order('id', desc=True).limit(100).execute().data)
    batch: list[dict] = []
    for row in rows:
        # A ladder is inserted in one go, highest price first.
        if batch and (
                float(row['price']) <= float(batch[-1]['price'])
                or datetime.fromisoformat(batch[0]['created_at'])
                - datetime.fromisoformat(row['created_at']) > timedelta(minutes=5)):
            break
        batch.append(row)
    if not batch:
        return None
    states = {row['state'] for row in batch}
    if 'canceled' in states and not states & {'pending', 'submitted', 'open'}:
        return None  # torn down, or a validate-only run that never rested
    ratio = 1 - step_pct / 100
    anchor = float(batch[-1]['price']) / ratio
    for row in batch:
        price = float(row['price'])
        rung = round(math.log(price / anchor) / math.log(ratio))
        if abs(anchor * ratio ** rung / price - 1) > 1e-4:
            return None  # step_pct has changed since
    return {'anchor': anchor, 'step_pct': step_pct, 'band_pct': band_pct,
            'rungs': None, 'laid_at': batch[-1]['created_at']}


def hydrate_ladder(sb, strategy, *, mode: str, pair: str, config: dict) -> None:
    """Restore what grid `top_up` needs. Runs after the fill hooks, so that a
    re-arm that just failed is already on record."""
    # Validate-only orders come back canceled, so a top-up would never stick.
    top_up = (strategy.params.get('top_up') is True
              and not (mode == 'live' and config.get('live_validate_only', True)))
    record = config.get(f'grid_ladder_{mode}')
    if record and record.get('pair') != pair:
        record = None
    if top_up and not record:
        record = infer_ladder(
            sb, mode=mode, pair=pair,
            step_pct=strategy.params.get('step_pct', 4.0),
            band_pct=strategy.params.get('band_pct', 25))
        # _initialized: something is working, so there should be a ladder.
        if not record and strategy._initialized:
            db.log_event(sb, 'warn', 'grid_top_up_no_ladder',
                         {'note': 'nothing to top up until the next ladder'})
    dead = []
    if top_up and record:
        # The margin covers clock drift between this runner and the database.
        since = (datetime.fromisoformat(record['laid_at'])
                 - timedelta(minutes=5)).isoformat()
        dead = (sb.table('orders').select('price,state,error,created_at')
                .eq('mode', mode).eq('strategy', 'grid').eq('pair', pair)
                .eq('side', 'buy').in_('state', ['failed', 'canceled'])
                .gte('created_at', since)
                .order('id', desc=True).execute().data)
        unconfirmed = sorted({float(o['price']) for o in dead if maybe_resting(o)})
        if unconfirmed:
            db.log_event(sb, 'warn', 'grid_rung_unconfirmed',
                         {'prices': unconfirmed,
                          'note': 'may be resting on Kraken; not topped up'})
    strategy.hydrate(top_up=top_up, ladder_record=record, dead_rungs=dead)


def save_ladder(sb, strategy, *, mode: str, pair: str, config: dict) -> None:
    """Persist the ladder record. Nothing is written until `top_up` has been
    switched on once; after that it stays current even while switched off."""
    key = f'grid_ladder_{mode}'
    record = getattr(strategy, '_ladder_record', None)
    if not record or (strategy.params.get('top_up') is not True
                      and key not in config):
        return
    record = {**record, 'pair': pair}
    if record != config.get(key):
        sb.table('strategy_config').upsert({
            'key': key, 'value': record,
            'updated_at': datetime.now(timezone.utc).isoformat(),
        }, on_conflict='key').execute()


def cancel_stale_entries(sb, broker, config: dict) -> None:
    """Entry limit buys that sat unfilled for 2x the cadence get re-priced by
    the next decision instead of chasing forever. Grid rungs (GTC) are exempt —
    grid has no interval_hours param."""
    interval_h = config.get('interval_hours')
    if not interval_h:
        return
    cutoff = datetime.now(timezone.utc) - timedelta(hours=2 * float(interval_h))
    for order in broker.open_orders():
        placed = datetime.fromisoformat(order.created_at)
        if order.side == 'buy' and order.lot_id is None and placed < cutoff:
            broker.cancel(order.id)
            db.log_event(sb, 'info', 'stale_entry_canceled',
                         {'order_id': order.id, 'price': order.price})


def process_fills(sb, fills, strategy, candle, *, mode: str, name: str,
                  pair: str, config: dict) -> None:
    """Run the strategy's fill hooks (rest the paired sell / re-arm rungs)."""
    for fill in fills:
        db.log_event(sb, 'info', f'{mode}_fill', {
            'side': fill['order']['side'], 'price': fill['price'],
            'volume': float(fill['order']['volume']),
            'reason': fill['order'].get('reason')})
        side = fill['order']['side']
        follow_ups = []
        if side == 'buy' and fill['lot'] is not None:
            portfolio = executor.load_portfolio(
                sb, mode, name, float(config.get('budget_usd', 500)))
            lot = next((l for l in portfolio.lots
                        if l.id == fill['lot']['id']), None)
            if lot is not None:
                follow_ups = strategy.on_buy_fill(lot, candle) or []
        elif side == 'sell' and fill['lot'] is not None:
            row = sb.table('lots').select('*').eq('id', fill['lot']['id']) \
                .execute().data[0]
            lot_obj = Lot(id=row['id'], strategy=name,
                          volume=float(row['volume']),
                          cost_usd=float(row['cost_usd']),
                          fee_usd=float(row['fee_usd']),
                          opened_at=datetime.fromisoformat(row['opened_at']),
                          state='closed')
            follow_ups = strategy.on_sell_fill(lot_obj, candle) or []
        executor.execute_intents(sb, follow_ups, mode=mode, strategy=name,
                                 pair=pair, config=config)


def cycle() -> int:
    sb = db.client()
    config = db.load_config(sb)
    mode = config.get('mode', 'off')
    if mode == 'off':
        print('mode=off, nothing to do')
        return 0
    if config.get('kill_switch') is True:
        db.log_event(sb, 'warn', 'kill_switch_active', {'mode': mode})
        return 0

    pair = config.get('pair', 'XBTUSD')
    name = config.get('active_strategy', 'dca_tp')
    fees = FeeModel(maker_pct=float(config.get('fee_maker_pct', 0.25)),
                    taker_pct=float(config.get('fee_taker_pct', 0.40)))
    params = {
        'budget_usd': float(config.get('budget_usd', 500)),
        'batch_usd': float(config.get('batch_usd', 50)),
        **(config.get(name) or {}),
    }
    strategy = REGISTRY[name](params, fees)

    # 1. Market data: refresh candle cache (guardrail checks freshness).
    try:
        candles = data.refresh_cache(pair, 1440)
        data.upsert_market_data(
            sb, pair, 1440, candles,
            since=datetime.now(timezone.utc) - timedelta(days=5))
    except Exception as exc:  # noqa: BLE001
        db.log_event(sb, 'error', 'candle_refresh_failed', {'error': str(exc)[:300]})
        candles = data.load_candles(pair, 1440)

    tick = ticker.fetch(pair)
    now = datetime.now(timezone.utc)
    decision_candle = Candle(ts=now, open=tick['last'], high=tick['last'],
                             low=tick['last'], close=tick['last'], volume=0.0)

    hydrate_strategy(sb, strategy, mode=mode, candles=candles, config=params)

    # 2. Reconcile fills from the previous cycle, then run fill hooks.
    if mode == 'paper':
        fills = executor.reconcile_paper(sb, strategy=name, pair=pair,
                                         ticker=tick, fees=fees)
    else:
        fills = executor.reconcile_live(sb, strategy=name, pair=pair)
        for legacy_pair in ('XBTUSD', 'ETHUSD'):
            for fill in executor.reconcile_live(sb, strategy='legacy',
                                                pair=legacy_pair):
                db.log_event(sb, 'info', 'legacy_exit_filled', {
                    'lot_id': (fill['lot'] or {}).get('id'),
                    'price': fill['price'],
                    'volume': float(fill['order']['volume'])})
    process_fills(sb, fills, strategy, decision_candle,
                  mode=mode, name=name, pair=pair, config=config)

    # 3. Decide.
    if name == 'grid':
        hydrate_ladder(sb, strategy, mode=mode, pair=pair, config=config)
    broker = executor.DbBroker(sb, mode, name)
    cancel_stale_entries(sb, broker, params)
    portfolio = executor.load_portfolio(sb, mode, name, params['budget_usd'])
    gate_open = mode == 'paper' or executor.live_gate_open(config)
    if not gate_open:
        db.log_event(sb, 'warn', 'live_gate_closed_skip_execution',
                     {'note': 'reconcile + snapshot only; see docs/human-actions.md item 7'})
        intents = []
    elif not risk.data_fresh(candles):
        db.log_event(sb, 'error', 'stale_market_data',
                     {'latest': str(candles["ts"].iloc[-1])})
        intents = []
    else:
        intents = strategy.on_candle(decision_candle, portfolio, broker)
        # Before the orders: after a crash, top-up can then finish the ladder.
        save_ladder(sb, strategy, mode=mode, pair=pair, config=config)

    # Persist any target changes the strategy made to existing lots (recycling).
    for intent in intents:
        if intent.side == 'sell' and intent.lot_id is not None:
            db.update_lot(sb, intent.lot_id, {'target_price': intent.price})

    equity = portfolio.equity(tick['last'])
    allowed = risk.filter_intents(sb, intents, mode=mode, config=config,
                                  portfolio=portfolio, broker=broker,
                                  equity=equity)
    executor.execute_intents(sb, allowed, mode=mode, strategy=name, pair=pair,
                             config=config)

    # 3b. Legacy lot exits (live only; self-guards on gate + validate-only).
    if mode == 'live':
        legacy.manage(sb, config)

    # 4. Snapshot + alerting.
    monitor.snapshot_and_alert(sb, mode=mode, strategy=name, pair=pair,
                               tick=tick, config=config)
    print(f'cycle done: mode={mode} strategy={name} equity={equity:.2f} '
          f'open_lots={len(portfolio.open_lots())} intents={len(intents)} '
          f'executed={len(allowed)}')
    return 0


def main() -> int:
    try:
        return cycle()
    except Exception:
        traceback.print_exc()
        try:
            sb = db.client()
            db.log_event(sb, 'error', 'cycle_crashed',
                         {'trace': traceback.format_exc()[-800:]})
        except Exception:
            pass
        return 1


def cli() -> None:
    sys.exit(main())


if __name__ == '__main__':
    cli()
