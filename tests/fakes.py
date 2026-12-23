"""In-memory stand-ins for Supabase and Kraken, so a whole bot cycle can run."""

import contextlib
import io
import os
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock

import pandas as pd

from bot import run


class FakeQuery:
    """The slice of the Supabase query builder that bot/ uses."""

    def __init__(self, rows: list[dict]):
        self.rows = rows
        self.filters, self.sort, self.count = [], None, None
        self.op, self.payload, self.key = 'select', None, None

    def select(self, *_):
        return self

    def insert(self, row):
        self.op, self.payload = 'insert', row
        return self

    def update(self, fields):
        self.op, self.payload = 'update', fields
        return self

    def upsert(self, row, on_conflict=None):
        self.op, self.payload, self.key = 'upsert', row, on_conflict.split(',')
        return self

    def _where(self, test):
        self.filters.append(test)
        return self

    def eq(self, col, val):
        return self._where(lambda r: r.get(col) == val)

    def neq(self, col, val):
        return self._where(lambda r: r.get(col) != val)

    def in_(self, col, vals):
        return self._where(lambda r: r.get(col) in vals)

    def gt(self, col, val):
        return self._where(lambda r: r.get(col) > val)

    def gte(self, col, val):
        return self._where(lambda r: r.get(col) >= val)

    def order(self, col, desc=False):
        self.sort = (col, desc)
        return self

    def limit(self, count):
        self.count = count
        return self

    def execute(self):
        if self.op == 'insert':
            now = datetime.now(timezone.utc).isoformat()
            row = {'id': len(self.rows) + 1, 'created_at': now, 'ts': now,
                   **self.payload}
            self.rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        if self.op == 'upsert':
            for row in self.rows:
                if all(row.get(k) == self.payload.get(k) for k in self.key):
                    row.update(self.payload)
                    break
            else:
                self.rows.append(dict(self.payload))
            return SimpleNamespace(data=[dict(self.payload)])
        hits = [r for r in self.rows if all(f(r) for f in self.filters)]
        if self.op == 'update':
            for row in hits:
                row.update(self.payload)
        if self.sort:
            hits.sort(key=lambda r: r[self.sort[0]], reverse=self.sort[1])
        return SimpleNamespace(data=[dict(r) for r in hits[:self.count]])


class FakeSupabase:
    def __init__(self, config: dict):
        self.tables = {'strategy_config': [
            {'key': k, 'value': v} for k, v in config.items()]}

    def table(self, name: str) -> FakeQuery:
        return FakeQuery(self.tables.setdefault(name, []))

    def rows(self, name: str) -> list[dict]:
        return self.tables.get(name, [])


def config(**overrides) -> dict:
    """The live grid settings from docs/live-operations.md, with both gates shut."""
    return {
        'mode': 'live', 'kill_switch': False, 'confirm_live': False,
        'live_validate_only': True, 'active_strategy': 'grid', 'pair': 'XBTUSD',
        'budget_usd': 500, 'batch_usd': 50, 'max_orders_per_day': 50,
        'fee_maker_pct': 0.40,
        'grid': {'step_pct': 4, 'band_pct': 25, 'recenter_pct': 10},
        **overrides,
    }


def run_cycle(sb: FakeSupabase, *, price: float = 100_000.0,
              allow_live: bool = False, reject=()) -> list[tuple[str, dict]]:
    """Run one real bot cycle. Returns every private Kraken call it made.

    Kraken refuses any order priced at one of `reject`, as it does a post-only
    order that would cross the market."""
    calls: list[tuple[str, dict]] = []

    def kraken(path, body=None):
        calls.append((path, dict(body or {})))
        if path.endswith('AddOrder'):
            if round(float(body['price'])) in {round(p) for p in reject}:
                raise ValueError('EOrder:Post only order')
            return {'txid': [f'TX{len(calls)}']}
        if path.endswith('QueryOrders'):
            return {t: {'status': 'open'} for t in body['txid'].split(',')}
        return {}

    today = datetime.now(timezone.utc)
    candles = pd.DataFrame([
        {'ts': pd.Timestamp(today - timedelta(days=d)), 'close': price}
        for d in range(40, 0, -1)])
    tick = {'ask': price, 'bid': price, 'last': price}

    with mock.patch.object(run.db, 'client', lambda: sb), \
            mock.patch.object(run.data, 'refresh_cache', lambda *a: candles), \
            mock.patch.object(run.data, 'upsert_market_data', lambda *a, **k: 0), \
            mock.patch.object(run.ticker, 'fetch', lambda pair: tick), \
            mock.patch('bot.kraken_api.private', kraken), \
            mock.patch.dict(os.environ, {'ALLOW_LIVE': '1' if allow_live else ''}), \
            contextlib.redirect_stdout(io.StringIO()):
        run.cycle()
    return calls


def orders_sent(calls: list[tuple[str, dict]]) -> list[dict]:
    return [body for path, body in calls if path.endswith('AddOrder')]
