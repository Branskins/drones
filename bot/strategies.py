"""The three candidate strategies from the plan, sharing one interface.

All take-profit targets are NET of fees: `tp_pct` means the lot's realized
gain after entry+exit fees is at least tp_pct. Entries are post-only-style
limit orders at the candle close (maker fee), re-attempted on the strategy's
cadence when unfilled. Exits are resting GTC limit sells (maker fee).
"""

from collections import deque
from datetime import datetime, timedelta

from bot.models import Candle, FeeModel, Intent, Lot, Portfolio

# Cash headroom so a batch-sized limit buy plus its maker fee always clears.
FEE_HEADROOM = 1.01

# Grid top-up: how often one rung may be rejected or canceled per UTC day before
# it is left alone until tomorrow. Each try counts against max_orders_per_day.
MAX_RUNG_ATTEMPTS = 3


def maybe_resting(order: dict) -> bool:
    """Whether a failed order might be on Kraken anyway. A timeout or a Kraken
    service error does not say if the order arrived, so placing it again could
    double it."""
    if order['state'] != 'failed':
        return False
    error = order.get('error') or ''
    if error.startswith(('live gate closed', 'pending order not found')):
        return False  # never reached Kraken
    rejected = error.startswith('E') and not error.startswith(
        ('EService', 'EGeneral:Internal'))
    return not rejected


class Strategy:
    name = 'base'

    def __init__(self, params: dict, fees: FeeModel | None = None):
        self.params = params
        self.fees = fees or FeeModel()

    # -- hooks -------------------------------------------------------------
    def on_candle(self, candle: Candle, portfolio: Portfolio, broker) -> list[Intent]:
        raise NotImplementedError

    def on_buy_fill(self, lot: Lot, candle: Candle) -> list[Intent]:
        """Default: set the lot's net take-profit and rest a GTC sell there."""
        tp = self.params.get('tp_pct', 4.0)
        lot.target_price = lot.target_for_net_gain(tp, self.fees.maker_pct)
        return [Intent(side='sell', ordertype='limit', volume=lot.volume,
                       price=lot.target_price, lot_id=lot.id,
                       reason=f'{self.name}:tp', ttl=0)]

    def on_sell_fill(self, lot: Lot, candle: Candle) -> list[Intent]:
        return []

    def hydrate(self, **state) -> None:
        """Restore private state for a stateless (cron) run, e.g.
        hydrate(last_entry_ts=..., closes=[...], initialized=True)."""
        for key, value in state.items():
            attr = f'_{key}'
            if not hasattr(self, attr):
                continue
            current = getattr(self, attr)
            if isinstance(current, deque):
                current.clear()
                current.extend(value)
            else:
                setattr(self, attr, value)

    # -- helpers -----------------------------------------------------------
    def _available_usd(self, portfolio: Portfolio, broker) -> float:
        return portfolio.cash_usd - broker.reserved_buy_usd()

    def _can_buy(self, batch_usd: float, portfolio: Portfolio, broker) -> bool:
        # Orders are sized to batch/FEE_HEADROOM so cost + maker fee always
        # fits inside batch_usd; requiring `batch_usd` cash is sufficient.
        budget = self.params['budget_usd']
        if portfolio.deployed_usd() + broker.reserved_buy_usd() + batch_usd > budget * 1.0001:
            return False
        return self._available_usd(portfolio, broker) >= batch_usd

    def _entry_intent(self, batch_usd: float, price: float, reason: str,
                      ttl: int = 1) -> Intent:
        return Intent(side='buy', ordertype='limit',
                      volume=batch_usd / FEE_HEADROOM / price, price=price,
                      reason=reason, ttl=ttl)


class DcaTakeProfit(Strategy):
    """S1 — the baseline formalized: fixed-cadence DCA, net take-profit."""
    name = 'dca_tp'

    def __init__(self, params: dict, fees: FeeModel | None = None):
        super().__init__(params, fees)
        self._last_entry_ts = None

    def on_candle(self, candle, portfolio, broker) -> list[Intent]:
        interval = timedelta(hours=self.params.get('interval_hours', 72))
        batch = self.params['batch_usd']
        if self._last_entry_ts is not None and candle.ts - self._last_entry_ts < interval:
            return []
        if any(o.side == 'buy' for o in broker.open_orders()):
            return []
        if not self._can_buy(batch, portfolio, broker):
            return []
        self._last_entry_ts = candle.ts
        return [self._entry_intent(batch, candle.close, f'{self.name}:dca')]


class DcaDip(Strategy):
    """S2 — dip-scaled DCA with trend filter and inventory recycling."""
    name = 'dca_dip'

    def __init__(self, params: dict, fees: FeeModel | None = None):
        super().__init__(params, fees)
        self._last_entry_ts = None
        self._closes = deque(maxlen=int(params.get('sma_days', 30)))
        self._peak_equity = 0.0
        self._halted = False

    def _multiplier(self, close: float) -> int:
        if len(self._closes) < self._closes.maxlen:
            return 1  # not enough history: behave like plain DCA
        sma = sum(self._closes) / len(self._closes)
        premium = close / sma - 1
        tiers = self.params.get('tiers', [[0.05, 0], [0.0, 1], [-0.05, 2], [-0.15, 3]])
        for threshold, mult in tiers:
            if premium >= threshold:
                return int(mult)
        return int(tiers[-1][1])

    def on_candle(self, candle, portfolio, broker) -> list[Intent]:
        self._closes.append(candle.close)
        intents: list[Intent] = []

        # Optional portfolio stop: liquidate and halt on deep equity drawdown.
        max_dd = self.params.get('max_dd_pct')
        equity = portfolio.equity(candle.close)
        self._peak_equity = max(self._peak_equity, equity)
        if self._halted:
            return []
        if max_dd and self._peak_equity > 0 and equity < self._peak_equity * (1 - max_dd / 100):
            self._halted = True
            for order in broker.open_orders():
                broker.cancel(order.id)
            return [Intent(side='sell', ordertype='market', volume=lot.volume,
                           lot_id=lot.id, reason=f'{self.name}:stop')
                    for lot in portfolio.open_lots()]

        # Inventory recycling: aging lots get their target cut to ~breakeven.
        max_age = self.params.get('max_age_days', 45)
        recycle_tp = self.params.get('recycle_tp_pct', 0.5)
        sell_orders = {o.lot_id: o for o in broker.open_orders() if o.side == 'sell'}
        for lot in portfolio.open_lots():
            age = (candle.ts - lot.opened_at).days
            if age >= max_age:
                new_target = lot.target_for_net_gain(recycle_tp, self.fees.maker_pct)
                if lot.target_price and new_target < lot.target_price - 1e-9:
                    order = sell_orders.get(lot.id)
                    if order is not None:
                        broker.cancel(order.id)
                    lot.target_price = new_target
                    intents.append(Intent(side='sell', ordertype='limit',
                                          volume=lot.volume, price=new_target,
                                          lot_id=lot.id,
                                          reason=f'{self.name}:recycle', ttl=0))

        # Dip-scaled entry.
        interval = timedelta(hours=self.params.get('interval_hours', 72))
        due = (self._last_entry_ts is None
               or candle.ts - self._last_entry_ts >= interval)
        if due and not any(o.side == 'buy' for o in broker.open_orders()):
            mult = self._multiplier(candle.close)
            batch = self.params['batch_usd'] * mult
            if mult > 0:
                # Cap to whatever budget remains.
                budget_left = (self.params['budget_usd'] - portfolio.deployed_usd()
                               - broker.reserved_buy_usd())
                batch = min(batch, budget_left)
                if batch >= self.params['batch_usd'] * 0.99 and \
                        self._available_usd(portfolio, broker) >= batch:
                    self._last_entry_ts = candle.ts
                    intents.append(self._entry_intent(batch, candle.close,
                                                      f'{self.name}:dip x{mult}'))
            else:
                self._last_entry_ts = candle.ts  # trend filter says skip this cycle
        return intents


class Grid(Strategy):
    """S3 — grid: resting limit buys at rungs below the anchor price; each
    fill immediately rests its paired sell one step up. When price walks up
    and away from the ladder by `recenter_pct`, the unfilled rungs are torn
    down and rebuilt around the current price (filled lots and their sells
    are never touched) — without this the grid goes dormant after one trend
    (the 12-year backtest's BTC grid made zero trades in 12 years).

    Opt-in (`top_up`): a rung of the current ladder that has neither a resting
    buy nor an unsold lot is placed again at its original price."""
    name = 'grid'

    def __init__(self, params: dict, fees: FeeModel | None = None):
        super().__init__(params, fees)
        self._initialized = False
        self._top_up = params.get('top_up') is True
        # The ladder last laid: anchor, step_pct, band_pct, rungs, laid_at.
        self._ladder_record = None
        # Failed and canceled buy orders since then.
        self._dead_rungs = []

    def _rung_prices(self, anchor: float, max_notional: float | None = None) -> list[float]:
        step = self.params.get('step_pct', 4.0) / 100
        band = self.params.get('band_pct', 25) / 100
        batch = self.params['batch_usd']
        cap = self.params['budget_usd'] if max_notional is None else max_notional
        max_rungs = int(cap // batch)
        prices = []
        price = anchor
        while len(prices) < max_rungs:
            price *= (1 - step)
            if price < anchor * (1 - band):
                break
            prices.append(price)
        return prices

    def _ladder(self, anchor: float, max_notional: float | None = None) -> list[Intent]:
        batch = self.params['batch_usd']
        return [self._entry_intent(batch, rung, f'{self.name}:rung', ttl=0)
                for rung in self._rung_prices(anchor, max_notional)]

    def _lay(self, candle: Candle, max_notional: float | None = None) -> list[Intent]:
        """A new ladder under the current price, remembered for top-ups."""
        intents = self._ladder(candle.close, max_notional)
        self._ladder_record = {
            'anchor': candle.close,
            'step_pct': self.params.get('step_pct', 4.0),
            'band_pct': self.params.get('band_pct', 25),
            'rungs': len(intents),
            'laid_at': candle.ts.isoformat(),
        }
        return intents

    def _missing_rungs(self, candle, portfolio, broker) -> list[float]:
        """Prices `top_up` should place again, highest first."""
        ladder = self._ladder_record
        if not (self._top_up and ladder):
            return []
        step = ladder['step_pct'] / 100
        floor = ladder['anchor'] * (1 - ladder['band_pct'] / 100)
        batch = self.params['batch_usd']
        count = ladder['rungs']
        if count is None:  # a ladder laid before it was recorded
            count = int(self.params['budget_usd'] // batch)

        def near(a: float, b: float) -> bool:
            return abs(a / b - 1) < step / 2

        taken = [o.price for o in broker.open_orders() if o.side == 'buy']
        taken += [lot.entry_price for lot in portfolio.open_lots()]
        room = min(self.params['budget_usd'] - portfolio.deployed_usd()
                   - broker.reserved_buy_usd(),
                   self._available_usd(portfolio, broker))
        today = candle.ts.date()

        missing = []
        price = ladder['anchor']
        for _ in range(count):
            price *= (1 - step)
            if price < floor or room * 1.0001 < batch:
                break
            if price >= candle.close or any(near(t, price) for t in taken):
                continue
            dead = [o for o in self._dead_rungs if near(float(o['price']), price)]
            tried_today = sum(
                datetime.fromisoformat(o['created_at']).date() == today
                for o in dead)
            if tried_today >= MAX_RUNG_ATTEMPTS or any(map(maybe_resting, dead)):
                continue
            missing.append(price)
            room -= batch
        return missing

    def on_candle(self, candle, portfolio, broker) -> list[Intent]:
        if not self._initialized:
            self._initialized = True
            return self._lay(candle)

        rung_buys = [o for o in broker.open_orders() if o.side == 'buy']
        step = self.params.get('step_pct', 4.0) / 100
        missing = self._missing_rungs(candle, portfolio, broker)

        # Opt-in (`extend_below`): every rung is filled and price has fallen
        # a full step below the cheapest lot, so the ladder is out of reach.
        # Lay a fresh ladder under the current price with whatever budget is
        # left. Existing lots and their sells are never touched.
        if self.params.get('extend_below') and not rung_buys and not missing:
            lots = portfolio.open_lots()
            if lots and candle.close < min(l.entry_price for l in lots) * (1 - step):
                # Profits can lift cash above what the budget cap still allows.
                room = min(self._available_usd(portfolio, broker),
                           self.params['budget_usd'] - portfolio.deployed_usd())
                return self._lay(candle, max_notional=room)

        # Rungs about to be topped up count as part of the ladder here.
        unfilled = [o.price for o in rung_buys] + missing
        recenter_pct = self.params.get('recenter_pct')
        # With nothing unfilled, every rung is inventory; sells will re-arm them.
        if recenter_pct and unfilled:
            implied_anchor = max(unfilled) / (1 - step)
            if candle.close > implied_anchor * (1 + recenter_pct / 100):
                # Price left the band upward: rebuild the unfilled rungs up here.
                for order in rung_buys:
                    broker.cancel(order.id)
                available = self._available_usd(portfolio, broker)
                return self._lay(candle, max_notional=available)

        return [self._entry_intent(self.params['batch_usd'], price,
                                   f'{self.name}:topup', ttl=0)
                for price in missing]

    def on_buy_fill(self, lot: Lot, candle: Candle) -> list[Intent]:
        step = self.params.get('step_pct', 4.0) / 100
        # Sell one step above the rung, but never below the net-gain floor.
        floor = lot.target_for_net_gain(
            self.params.get('min_net_pct', 0.5), self.fees.maker_pct)
        lot.target_price = max(lot.entry_price * (1 + step), floor)
        return [Intent(side='sell', ordertype='limit', volume=lot.volume,
                       price=lot.target_price, lot_id=lot.id,
                       reason=f'{self.name}:tp', ttl=0)]

    def on_sell_fill(self, lot: Lot, candle: Candle) -> list[Intent]:
        # Cycle complete: re-arm the rung this lot was bought at.
        return [self._entry_intent(self.params['batch_usd'], lot.entry_price,
                                   f'{self.name}:rearm', ttl=0)]


REGISTRY = {cls.name: cls for cls in (DcaTakeProfit, DcaDip, Grid)}
