# CLAUDE.md

Run the tests with `bash scripts/check.sh`. CI and the cloud Stop hook run the same script, and it needs no database or API keys.

## Real money

The bot has traded real money since 2026-07-22. Merging to `main` deploys it: the scheduled workflow runs whatever is there, and Vercel ships `web/`.

- Read `docs/live-operations.md` before changing `bot/` or `strategy_config`, because it records what broke at go-live. Setting `kill_switch=true` stops the bot.
- Don't run `python -m bot.run` outside the scheduled workflow. It shares the live database and can overlap a scheduled cycle. Without `ALLOW_LIVE=1` it still records fills but marks their follow-up orders `failed`, which can leave a lot `exiting` with no sell.
- Don't run `pipeline.py`, `bot.data` or `bot.legacy_import` to try something out, because they write to the live database. `bot.data` and `bot.run` also rewrite the tracked `backtest/data/*.csv` files.
- Don't commit real keys or account exports, because this repository is public.

## What the code doesn't show

- The same strategy classes run in the backtest and live, but each live cycle is a fresh process. Rebuild anything a strategy remembers in `hydrate_strategy` (`bot/run.py`), or it works in the backtest and silently fails live.
- Orders from fill hooks and legacy sells skip `risk.filter_intents`, so enforce a limit where those orders are created if it must hold for them.
- `web/lib/grid-sim.ts` is a hand port of `Grid`, `filter_intents` and the backtest fill rules. Change them together, including the fallbacks in `liveSettings` (`web/app/simulator/page.tsx`), or the simulator misleads.
- The grid tops up a partial ladder only with `grid.top_up` on (off by default); otherwise it waits for a recenter.
- The account's maker fee is 0.40%, but `FeeModel` and `backtest/study.py` default to 0.25%, so `docs/strategy-study.md` understates costs.
- `python -m backtest.validate_baseline` must pass before you trust a change to the accounting. It needs the real database, so ask me to run it.
- The dashboard places no orders on purpose: a manual sell would not update the bot's `lots` table.
- `pipeline.py --setup` applies `sql/bot.ddl.sql`. The other `sql/*.ddl.sql` files are reference copies, kept in step with Supabase by hand.
- The bot reads `PUBLIC_KEY` / `PRIVATE_KEY`. CI fills them from the `KRAKEN_BOT_*` secrets, so a local run would use the pipeline's key.
- The web app is on Next.js 16, where middleware is called `proxy.ts`.
