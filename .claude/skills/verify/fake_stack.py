"""Run real bot cycles against fakes, one per price, and print what changed.

    PYTHONPATH=. .venv/bin/python .claude/skills/verify/fake_stack.py 100000 95000 100000

--set KEY=JSON changes a strategy_config value (mode defaults to paper).
--serve PORT then keeps serving the result as a fake Supabase for web/.
"""

import tests  # noqa: F401  isort: skip  (fake env and no outbound network, first)

import argparse
import base64
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl, urlsplit

from tests.fakes import FakeSupabase, config, run_cycle

# The real database returns null for unset columns, not a missing key.
NULLABLE = {'lots': ['target_price', 'closed_at', 'proceeds_usd', 'sell_order_id'],
            'orders': ['kraken_txid', 'error', 'filled_volume']}
# The pipeline fills `trades`, not the bot, so /ledger gets sample rows.
TRADES = [{'base_ledger_id': 'FAKE-LEDGER-1', 'asset': 'XXBT', 'status': 'available',
           'volume': 0.001, 'price_usd': 90000, 'cost_usd': 90, 'fee_usd': 0.36,
           'executed_at': '2026-01-05T00:00:00+00:00'}]
USER = {'id': '00000000-0000-0000-0000-000000000001', 'aud': 'authenticated',
        'role': 'authenticated', 'email': 'verify@example.invalid',
        'app_metadata': {}, 'user_metadata': {},
        'created_at': '2026-01-01T00:00:00Z'}


def session() -> dict:
    """A made-up login that the web app's Supabase client accepts."""
    expires = int(time.time()) + 3600
    parts = [{'alg': 'HS256', 'typ': 'JWT'}, {'sub': USER['id'], 'exp': expires}]
    token = '.'.join(base64.urlsafe_b64encode(json.dumps(p).encode())
                     .decode().rstrip('=') for p in parts) + '.fake'
    return {'access_token': token, 'token_type': 'bearer', 'expires_in': 3600,
            'expires_at': expires, 'refresh_token': 'fake', 'user': USER}


def select(sb: FakeSupabase, table: str, query: list[tuple]) -> list[dict]:
    rows = [{**dict.fromkeys(NULLABLE.get(table, [])), **r} for r in sb.rows(table)]
    order, limit = None, None
    for key, value in query:
        op, _, arg = value.partition('.')
        if key == 'order':
            order = value.split('.')
        elif key == 'limit':
            limit = int(value)
        elif key in ('select', 'or'):
            continue
        elif op == 'eq':
            rows = [r for r in rows if str(r.get(key)) == arg]
        elif op == 'in':
            wanted = [v.strip('"') for v in arg.strip('()').split(',')]
            rows = [r for r in rows if str(r.get(key)) in wanted]
        else:
            raise ValueError(f'fake database does not support {key}={value}')
    if order:
        rows.sort(key=lambda r: r[order[0]], reverse=order[-1] == 'desc')
    return rows[:limit]


def serve(sb: FakeSupabase, port: int) -> None:
    class Handler(BaseHTTPRequestHandler):
        def reply(self, status, body=None):
            self.send_response(status)
            for name in ('Origin', 'Headers', 'Methods'):
                self.send_header(f'Access-Control-Allow-{name}', '*')
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def do_OPTIONS(self):
            self.reply(200)

        def do_POST(self):
            path = urlsplit(self.path).path
            if path == '/auth/v1/token':
                self.reply(200, session())
            else:
                self.reply(404, {'message': f'fake database has no POST {path}'})

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == '/auth/v1/user':
                self.reply(200, USER)
            elif url.path.startswith('/rest/v1/'):
                try:
                    self.reply(200, select(sb, url.path.rsplit('/', 1)[1],
                                           parse_qsl(url.query)))
                except ValueError as exc:
                    self.reply(400, {'message': str(exc)})
            else:
                self.reply(404, {'message': 'not found'})

    print(f'fake Supabase on http://127.0.0.1:{port}', flush=True)
    ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('prices', type=float, nargs='+')
    parser.add_argument('--set', action='append', default=[], metavar='KEY=JSON')
    parser.add_argument('--serve', type=int, metavar='PORT')
    args = parser.parse_args()

    settings = {k: json.loads(v) for k, v in (s.split('=', 1) for s in args.set)}
    sb = FakeSupabase(config(**{'mode': 'paper', 'confirm_live': True,
                                'live_validate_only': False, **settings}))
    sb.tables['trades'] = [dict(t) for t in TRADES]

    seen = {}
    for price in args.prices:
        events = len(sb.rows('bot_events'))
        calls = run_cycle(sb, price=price, allow_live=True)
        print(f'\n--- cycle at {price:,.0f}: {len(calls)} private Kraken call(s)')
        for o in sb.rows('orders'):
            line = (f"order {o['id']:>3} {o['side']:<4} {o['price']:>10,.0f} "
                    f"{o['state']:<9} {o['reason']}")
            if seen.get(o['id']) != line:
                print(line)
                seen[o['id']] = line
        for e in sb.rows('bot_events')[events:]:
            if e['severity'] != 'info':
                print(f"{e['severity']}: {e['kind']} {e.get('detail')}")
        held = [lot for lot in sb.rows('lots') if lot['state'] != 'closed']
        print(f'unsold lots: {len(held)}, spent '
              f"${sum(x['cost_usd'] + x['fee_usd'] for x in held):,.2f}")

    if args.serve:
        serve(sb, args.serve)


if __name__ == '__main__':
    main()
