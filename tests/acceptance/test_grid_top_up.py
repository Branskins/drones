"""Acceptance tests for the grid top-up (the "partial ladder self-heal").

With `grid.top_up` on, a rung that is missing from the ladder comes back at its
original price. With it off, nothing changes. Each test runs real bot cycles, so
whatever the grid needs to remember has to survive from one cycle to the next.
"""

import json
import subprocess
import unittest
from pathlib import Path

from tests.fakes import FakeSupabase, config, run_cycle

GRID = {'step_pct': 4, 'band_pct': 25, 'recenter_pct': 10}
TOP_UP = {**GRID, 'top_up': True}
LIVE = {'mode': 'live', 'confirm_live': True, 'live_validate_only': False}
ROOT = Path(__file__).resolve().parents[2]


def ladder(anchor: float) -> list[float]:
    """The seven rung prices under an anchor, highest first."""
    return [anchor * 0.96 ** k for k in range(1, 8)]


def bot(*, grid=TOP_UP, mode='paper', **settings) -> FakeSupabase:
    return FakeSupabase(config(**{'mode': mode, 'grid': grid, **settings}))


def change(sb: FakeSupabase, key: str, value) -> None:
    sb.table('strategy_config').update({'value': value}).eq('key', key).execute()


def resting_buys(sb: FakeSupabase) -> list[float]:
    return sorted((o['price'] for o in sb.rows('orders') if o['side'] == 'buy'
                   and o['state'] in ('pending', 'submitted', 'open')),
                  reverse=True)


class GridTopUp(unittest.TestCase):
    def assertRungs(self, sb, expected):
        got = resting_buys(sb)
        self.assertEqual([round(p) for p in got], [round(p) for p in expected])

    # -- the new behaviour ------------------------------------------------

    def test_rungs_vetoed_by_the_order_cap_are_placed_later(self):
        sb = bot(max_orders_per_day=5)
        run_cycle(sb, price=100_000)
        self.assertRungs(sb, ladder(100_000)[:5])
        change(sb, 'max_orders_per_day', 50)
        run_cycle(sb, price=100_000)
        self.assertRungs(sb, ladder(100_000))

    def test_rung_that_kraken_rejected_is_placed_again(self):
        sb = bot(**LIVE)
        run_cycle(sb, price=100_000, allow_live=True, reject=[ladder(100_000)[2]])
        self.assertEqual(len(resting_buys(sb)), 6)
        run_cycle(sb, price=100_000, allow_live=True)
        self.assertRungs(sb, ladder(100_000))

    def test_rejected_top_rung_returns_at_its_original_price(self):
        sb = bot(**LIVE)
        run_cycle(sb, price=100_000, allow_live=True, reject=[ladder(100_000)[0]])
        run_cycle(sb, price=100_000, allow_live=True)
        self.assertRungs(sb, ladder(100_000))

    def test_missing_rungs_return_without_duplicating_a_filled_one(self):
        sb = bot(max_orders_per_day=5)
        run_cycle(sb, price=100_000)
        change(sb, 'max_orders_per_day', 50)
        run_cycle(sb, price=95_000)  # the top rung fills
        self.assertRungs(sb, ladder(100_000)[1:])
        self.assertEqual(len(sb.rows('lots')), 1)

    # -- what must not change ---------------------------------------------

    def test_off_by_default_leaves_a_partial_ladder_alone(self):
        sb = bot(grid=GRID, max_orders_per_day=5)
        run_cycle(sb, price=100_000)
        change(sb, 'max_orders_per_day', 50)
        run_cycle(sb, price=100_000)
        self.assertRungs(sb, ladder(100_000)[:5])

    def test_full_ladder_places_nothing_more(self):
        sb = bot()
        for _ in range(3):
            run_cycle(sb, price=100_000)
        self.assertEqual(len(sb.rows('orders')), 7)

    def test_re_armed_rung_is_not_doubled(self):
        sb = bot()
        run_cycle(sb, price=100_000)
        run_cycle(sb, price=95_000)   # the top rung fills
        run_cycle(sb, price=100_000)  # its sell fills and re-arms it
        self.assertRungs(sb, ladder(100_000))

    def test_never_places_a_buy_at_or_above_the_market(self):
        sb = bot(**LIVE)
        run_cycle(sb, price=100_000, allow_live=True, reject=[ladder(100_000)[0]])
        run_cycle(sb, price=94_000, allow_live=True)  # below the missing rung
        self.assertRungs(sb, ladder(100_000)[1:])

    def test_budget_still_caps_the_ladder(self):
        sb = bot(max_orders_per_day=5)
        run_cycle(sb, price=100_000)
        change(sb, 'max_orders_per_day', 50)
        change(sb, 'budget_usd', 250)  # room for the five that rest, no more
        run_cycle(sb, price=100_000)
        self.assertRungs(sb, ladder(100_000)[:5])

    def test_recentering_does_not_bring_back_the_old_ladder(self):
        sb = bot()
        run_cycle(sb, price=100_000)
        run_cycle(sb, price=112_000)  # recenters
        run_cycle(sb, price=112_000)
        self.assertRungs(sb, ladder(112_000))


class SimulatorMatches(unittest.TestCase):
    """The same cap scenario in web/lib/grid-sim.ts, run by node."""

    def open_buys(self, top_up: bool) -> int:
        settings = {
            'budget_usd': 500, 'batch_usd': 50, 'step_pct': 4, 'band_pct': 25,
            'recenter_pct': 10, 'min_net_pct': 0.5, 'extend_below': False,
            'top_up': top_up, 'max_open_lots': 10, 'max_orders_per_day': 5,
            'max_drawdown_pct': 100, 'fee_maker_pct': 0.4}
        days = [{'ts': i * 86_400_000, 'high': 100_000, 'low': 100_000,
                 'close': 100_000} for i in range(3)]
        script = (
            "import { simulate, EMPTY_START } from './web/lib/grid-sim.ts';\n"
            f"const r = simulate({json.dumps(settings)}, {json.dumps(days)}, "
            "EMPTY_START, 100000);\n"
            "console.log(r.openBuys);")
        done = subprocess.run(
            ['node', '--input-type=module', '-e', script], cwd=ROOT,
            capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        return int(done.stdout)

    def test_top_up_places_the_vetoed_rungs_next_day(self):
        self.assertEqual(self.open_buys(top_up=True), 7)

    def test_off_keeps_the_partial_ladder(self):
        self.assertEqual(self.open_buys(top_up=False), 5)


if __name__ == '__main__':
    unittest.main()
