---
name: verify
description: Run the bot and the web app for real against a fake Supabase and Kraken, to confirm a change works. Use after changing bot/, backtest/ or web/. Never touches the live database or exchange.
---

# Verify

Run from the repository root, after `bash scripts/check.sh` has installed the dependencies.

Use only the fakes below. `python -m bot.run`, `pipeline.py`, `bot.data` and `npm run dev` on its own all reach live services.

## Bot

One real cycle per price. Choose prices that walk through the behaviour you changed, and say what you expect before you read the output.

```bash
PYTHONPATH=. .venv/bin/python .claude/skills/verify/fake_stack.py 100000 95000 100000
```

`--set KEY=JSON` changes a setting, for example `--set 'mode="live"'` or `--set 'grid={"step_pct": 4, "band_pct": 25}'`.

## Web

Start the fake database and the dev server in the background, and keep their process ids. Use the last price you gave the bot as `FAKE_BTC_PRICE`.

```bash
PYTHONPATH=. .venv/bin/python .claude/skills/verify/fake_stack.py 100000 95000 100000 --serve 54321
```

```bash
cd web && NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 NEXT_PUBLIC_SUPABASE_ANON_KEY=fake FAKE_BTC_PRICE=100000 NODE_OPTIONS="--require $PWD/../.claude/skills/verify/fake_kraken.cjs" npm run dev -- -p 3100
```

When the dev server says it is ready:

```bash
node .claude/skills/verify/screenshot.cjs http://localhost:3100 /tmp
```

Open the screenshots and check the change in them; a page that loads is not proof. Then stop both processes.

## What this can't show

The real table schema, row-level security, the SQL functions, and how Kraken treats an order (post-only rejections, partial fills). Say so when a change depends on one of these.
