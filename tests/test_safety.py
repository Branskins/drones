"""The rules that keep real money safe, checked by running real bot cycles."""

import unittest

from tests.fakes import FakeSupabase, config, orders_sent, run_cycle

LIVE = {'confirm_live': True, 'live_validate_only': False}


class Stops(unittest.TestCase):
    def test_mode_off_does_nothing(self):
        sb = FakeSupabase(config(mode='off', **LIVE))
        self.assertEqual(run_cycle(sb, allow_live=True), [])
        self.assertEqual(sb.rows('orders'), [])

    def test_kill_switch_beats_open_gates(self):
        sb = FakeSupabase(config(kill_switch=True, **LIVE))
        self.assertEqual(run_cycle(sb, allow_live=True), [])
        self.assertEqual(sb.rows('orders'), [])


class LiveGates(unittest.TestCase):
    def test_no_orders_without_allow_live(self):
        sb = FakeSupabase(config(**LIVE))
        self.assertEqual(orders_sent(run_cycle(sb, allow_live=False)), [])
        self.assertEqual(sb.rows('orders'), [])

    def test_no_orders_without_confirm_live(self):
        sb = FakeSupabase(config(confirm_live=False, live_validate_only=False))
        self.assertEqual(orders_sent(run_cycle(sb, allow_live=True)), [])
        self.assertEqual(sb.rows('orders'), [])

    def test_validate_only_is_the_default(self):
        settings = config(confirm_live=True)
        del settings['live_validate_only']
        sent = orders_sent(run_cycle(FakeSupabase(settings), allow_live=True))
        self.assertTrue(sent)
        self.assertTrue(all(body.get('validate') is True for body in sent))

    def test_open_gates_send_post_only_buys_within_budget(self):
        # Also proves the two tests above can fail: orders do reach the fake.
        sent = orders_sent(run_cycle(FakeSupabase(config(**LIVE)), allow_live=True))
        self.assertTrue(sent)
        for body in sent:
            self.assertEqual((body['type'], body['ordertype'], body['oflags']),
                             ('buy', 'limit', 'post'))
            self.assertNotIn('validate', body)
        self.assertLessEqual(
            sum(float(b['volume']) * float(b['price']) for b in sent), 500)


class Paper(unittest.TestCase):
    def test_fill_rests_a_sell_and_never_calls_kraken(self):
        sb = FakeSupabase(config(mode='paper'))
        calls = run_cycle(sb, price=100_000)          # lay the ladder
        calls += run_cycle(sb, price=95_000)          # the top rung fills
        self.assertEqual(calls, [])
        [lot] = sb.rows('lots')
        self.assertEqual(lot['state'], 'exiting')
        [sell] = [o for o in sb.rows('orders') if o['side'] == 'sell']
        self.assertGreater(sell['price'], 96_000)


class Guardrails(unittest.TestCase):
    def test_order_cap_limits_buys(self):
        sb = FakeSupabase(config(max_orders_per_day=2, **LIVE))
        self.assertEqual(len(orders_sent(run_cycle(sb, allow_live=True))), 2)


class LegacyExits(unittest.TestCase):
    def test_legacy_sell_is_never_below_its_target(self):
        sb = FakeSupabase(config(**LIVE))
        sb.table('lots').insert({
            'mode': 'live', 'strategy': 'legacy', 'asset': 'XXBT',
            'volume': 0.001, 'cost_usd': 104.0, 'fee_usd': 0.4,
            'target_price': 106_000.0, 'state': 'open',
            'opened_at': '2026-01-01T00:00:00+00:00'}).execute()
        sent = orders_sent(run_cycle(sb, price=100_000, allow_live=True))
        [sell] = [b for b in sent if b['type'] == 'sell']
        self.assertGreaterEqual(float(sell['price']), 106_000.0)


if __name__ == '__main__':
    unittest.main()
