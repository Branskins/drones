"""Top-up cases where getting it wrong would double an order or burn the order cap."""

import unittest

from tests.fakes import FakeSupabase, config, orders_sent, run_cycle

GRID = {'step_pct': 4, 'band_pct': 25, 'recenter_pct': 10}
TOP_UP = {**GRID, 'top_up': True}
LIVE = {'confirm_live': True, 'live_validate_only': False}
RUNGS = [round(100_000 * 0.96 ** k) for k in range(1, 8)]


def bot(**settings) -> FakeSupabase:
    return FakeSupabase(config(**{'grid': TOP_UP, **LIVE, **settings}))


def cycle(sb, price=100_000, **kwargs) -> list[int]:
    """Run a live cycle and return the buy prices sent to Kraken."""
    sent = orders_sent(run_cycle(sb, price=price, allow_live=True, **kwargs))
    return [round(float(b['price'])) for b in sent if b['type'] == 'buy']


def change(sb, key, value):
    sb.table('strategy_config').update({'value': value}).eq('key', key).execute()


def lay_before_the_change(**kwargs) -> FakeSupabase:
    """A ladder laid with top_up off, so nothing records it. Then switch on."""
    sb = bot(grid=GRID)
    cycle(sb, **kwargs)
    change(sb, 'grid', TOP_UP)
    return sb


class Unconfirmed(unittest.TestCase):
    def test_a_submit_that_may_have_arrived_is_not_repeated(self):
        for error in ('<urlopen error timed out>', 'EService:Timeout'):
            sb = bot()
            cycle(sb, reject=[RUNGS[2]])
            [row] = [o for o in sb.rows('orders') if o['state'] == 'failed']
            row['error'] = error
            self.assertEqual(cycle(sb), [], error)


class RetryLimit(unittest.TestCase):
    def test_a_rung_kraken_keeps_rejecting_is_tried_three_times_a_day(self):
        sb = bot()
        sent = [p for _ in range(6) for p in cycle(sb, reject=[RUNGS[2]])]
        self.assertEqual(sent.count(RUNGS[2]), 3)
        self.assertEqual(len(sb.rows('orders')), 9)  # 7 rungs and 2 retries


class ValidateOnly(unittest.TestCase):
    def test_no_top_up_while_orders_cannot_rest(self):
        sb = bot(max_orders_per_day=5)
        cycle(sb)
        cycle(sb, price=95_000)  # nothing new without a fill on Kraken
        change(sb, 'max_orders_per_day', 50)
        change(sb, 'live_validate_only', True)
        self.assertEqual(cycle(sb), [])


class OlderLadders(unittest.TestCase):
    def test_missing_top_rung_is_restored(self):
        sb = lay_before_the_change(reject=[RUNGS[0]])
        self.assertEqual(cycle(sb), [RUNGS[0]])

    def test_filled_top_rung_keeps_the_others_in_place(self):
        sb = FakeSupabase(config(mode='paper', grid=GRID, max_orders_per_day=5))
        run_cycle(sb, price=100_000)
        run_cycle(sb, price=95_000)  # the top rung fills
        change(sb, 'grid', TOP_UP)
        change(sb, 'max_orders_per_day', 50)
        run_cycle(sb, price=95_000)
        topped = [round(o['price']) for o in sb.rows('orders')
                  if o['reason'] == 'grid:topup']
        self.assertEqual(topped, RUNGS[5:])

    def test_changed_step_means_no_top_up(self):
        sb = lay_before_the_change(reject=[RUNGS[2]])
        change(sb, 'grid', {**TOP_UP, 'step_pct': 3})
        self.assertEqual(cycle(sb), [])

    def test_torn_down_ladder_stays_down(self):
        sb = lay_before_the_change(reject=[RUNGS[6]])
        for row in sb.rows('orders'):
            if row['state'] != 'failed':
                row['state'] = 'canceled'
        sb.table('lots').insert({
            'mode': 'live', 'strategy': 'grid', 'asset': 'XXBT',
            'volume': 0.0005, 'cost_usd': 40.0, 'fee_usd': 0.2,
            'target_price': 120_000.0, 'state': 'open',
            'opened_at': '2026-01-01T00:00:00+00:00'}).execute()
        self.assertEqual(cycle(sb), [])


class Recenter(unittest.TestCase):
    def test_new_ladder_that_was_fully_vetoed_is_the_one_topped_up(self):
        sb = FakeSupabase(config(mode='paper', grid=TOP_UP, max_orders_per_day=7))
        run_cycle(sb, price=100_000)
        run_cycle(sb, price=112_000)  # recenters, but the cap is used up
        change(sb, 'max_orders_per_day', 50)
        run_cycle(sb, price=112_000)
        resting = [o['price'] for o in sb.rows('orders') if o['state'] == 'open']
        self.assertEqual(round(max(resting)), round(112_000 * 0.96))


class Off(unittest.TestCase):
    def test_nothing_is_recorded_until_top_up_is_switched_on(self):
        sb = bot(grid=GRID)
        cycle(sb)
        keys = {row['key'] for row in sb.rows('strategy_config')}
        self.assertNotIn('grid_ladder_live', keys)


if __name__ == '__main__':
    unittest.main()
