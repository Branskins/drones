# Review instructions

This repository trades real money, and merging to `main` deploys it. A failure here means money lost or moved wrongly, a key or account data exposed, or the bot quietly doing nothing.

## What matters

- An order placed while a live gate or the kill switch is closed, or sent without `validate=true` while `live_validate_only` is set.
- A duplicate or oversized order, a way around the budget or order cap, or a sell below its target.
- State that can drift between the database and Kraken, such as a crash between two writes that leaves a lot `exiting` with no sell.
- Behavior that works in the backtest but not live, where every cycle starts from the database.
- A change to the grid or the risk checks without the matching change in `web/lib/grid-sim.ts`.
- A change in order behavior that takes effect on merge, with no `strategy_config` flag that is off by default.
- A secret or account export in the diff, or data readable by more people than before.
- A weakened or removed test, check or workflow step.

## Evidence

Give a file and line for every finding, and the input or sequence of events that triggers it. Without both, ask it as a question instead.

## Skip

- What `scripts/check.sh` already reports: syntax errors, test failures, and web lint, type and build errors.
- The candle files in `backtest/data/`.

## Nits

Report at most five, then say how many more you saw.
