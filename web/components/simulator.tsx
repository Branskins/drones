'use client';

import { useDeferredValue, useMemo, useState } from 'react';
import LineChart from '@/components/line-chart';
import { fmt, usd } from '@/lib/format';
import {
  EMPTY_START,
  dailySwingPct,
  quantile,
  randomPath,
  simulate,
  type Settings,
  type SimCandle,
  type SimResult,
  type StartState,
  type Veto,
} from '@/lib/grid-sim';

const YOURS = '#3987e5';
const CURRENT = '#d95926';
const PATHS = 200;

type NumberKey = Exclude<keyof Settings, 'extend_below' | 'top_up'>;
type PathKey = 'to' | 'days' | 'swing';
type Mode = 'today' | 'past';

interface Field<K extends string = string> {
  key: K;
  label: string;
  unit?: string;
  min: number;
  max: number;
  step: number;
  hint?: string;
}

const GRID_FIELDS: Field<NumberKey>[] = [
  {
    key: 'budget_usd', label: 'Budget', unit: '$', min: 10, max: 100000, step: 50,
    hint: 'Most money the grid can have in open buys and lots. The bot does not check that Kraken holds this much.',
  },
  { key: 'batch_usd', label: 'Size of each buy', unit: '$', min: 5, max: 10000, step: 5 },
  {
    key: 'step_pct', label: 'Gap between buys', unit: '%', min: 0.5, max: 50, step: 0.5,
    hint: 'Each new lot also sells this far above its buy price.',
  },
  {
    key: 'band_pct', label: 'Ladder depth', unit: '%', min: 1, max: 90, step: 1,
    hint: 'How far below the starting price the buys reach.',
  },
  {
    key: 'recenter_pct', label: 'Move ladder up after a rise of', unit: '%', min: 0, max: 100, step: 1,
    hint: '0 turns this off.',
  },
  {
    key: 'min_net_pct', label: 'Minimum profit per sale', unit: '%', min: 0, max: 50, step: 0.5,
    hint: 'After fees.',
  },
];

const RISK_FIELDS: Field<NumberKey>[] = [
  {
    key: 'max_drawdown_pct', label: 'Stop new ladders at a drawdown of', unit: '%', min: 1, max: 100, step: 1,
    hint: 'Fall from the highest value so far. Buys that replace a sold lot still go out.',
  },
  { key: 'max_open_lots', label: 'Most open lots', min: 1, max: 1000, step: 1 },
  { key: 'max_orders_per_day', label: 'Most orders per day', min: 1, max: 1000, step: 1 },
  {
    key: 'fee_maker_pct', label: 'Kraken fee per order', unit: '%', min: 0, max: 5, step: 0.05,
    hint: 'Match your real fee tier. This setting does not change what Kraken charges.',
  },
];

const PATH_FIELDS: Field<PathKey>[] = [
  { key: 'to', label: 'BTC ends at', unit: '$', min: 1000, max: 1000000, step: 1000 },
  { key: 'days', label: 'Length', unit: 'days', min: 7, max: 720, step: 1 },
  {
    key: 'swing', label: 'Typical daily move', unit: '%', min: 0, max: 15, step: 0.1,
    hint: 'Starts at the average of the past two years.',
  },
];

const CONFIG_PATH: Partial<Record<keyof Settings, string>> = {
  step_pct: 'grid.step_pct',
  band_pct: 'grid.band_pct',
  recenter_pct: 'grid.recenter_pct',
  min_net_pct: 'grid.min_net_pct',
  extend_below: 'grid.extend_below',
  top_up: 'grid.top_up',
};

const VETO_TEXT: Record<Veto, string> = {
  drawdown: 'the drawdown limit',
  budget: 'the budget',
  max_lots: 'the open-lots limit',
  max_orders: 'the orders-per-day limit',
};

const boxClass = 'grid gap-3 rounded-lg border border-neutral-800 p-4';
const buttonClass = 'rounded-md border border-neutral-600 px-3 py-1.5 hover:bg-neutral-800';
const cellClass = 'border border-neutral-700 px-2 py-1.5 text-right tabular-nums';

function parse(text: string, field: Field): number | null {
  const value = Number(text);
  return text.trim() !== '' && value >= field.min && value <= field.max ? value : null;
}

function NumberField({
  field,
  text,
  live,
  onChange,
}: {
  field: Field;
  text: string;
  live?: number;
  onChange: (text: string) => void;
}) {
  const value = parse(text, field);
  const id = `sim-${field.key}`;
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id}>
          {field.label}
          {field.unit && ` (${field.unit})`}
        </label>
        <input
          id={id}
          type="number"
          min={field.min}
          max={field.max}
          step={field.step}
          value={text}
          aria-invalid={value === null}
          aria-describedby={`${id}-note`}
          onChange={(e) => onChange(e.target.value)}
          className={`w-28 shrink-0 rounded-md border bg-neutral-950 px-2 py-1 text-right ${
            value === null ? 'border-red-500' : 'border-neutral-700'
          }`}
        />
      </div>
      <p id={`${id}-note`} className="text-sm text-neutral-400">
        {value === null ? (
          <span className="text-red-400">
            Enter {field.min} to {field.max}. Results use the last valid number.
          </span>
        ) : (
          <>
            {live !== undefined && live !== value && (
              <span className="text-neutral-100">Bot uses {live}. </span>
            )}
            {field.hint}
          </>
        )}
      </p>
    </div>
  );
}

/** The text in each box, plus the last valid number typed into it. */
function useNumbers<K extends string>(initial: Record<K, number>, fields: Field<K>[]) {
  const asText = () =>
    Object.fromEntries(fields.map((f) => [f.key, String(initial[f.key])])) as Record<K, string>;
  const [text, setText] = useState(asText);
  const [values, setValues] = useState(initial);
  return {
    text,
    values,
    set(field: Field<K>, next: string) {
      setText((t) => ({ ...t, [field.key]: next }));
      const value = parse(next, field);
      if (value !== null) setValues((v) => ({ ...v, [field.key]: value }));
    },
    reset() {
      setText(asText());
      setValues(initial);
    },
  };
}

const signed = (n: number) => (n > 0.005 ? `+${usd(n)}` : usd(Math.abs(n) < 0.005 ? 0 : n));
const wholeUsd = (n: number) => usd(n, 0);

const ROWS: { label: string; value: (r: SimResult) => string }[] = [
  { label: 'Total profit or loss', value: (r) => signed(r.profit) },
  { label: 'Locked in by sales', value: (r) => signed(r.realized) },
  { label: 'Change in value of unsold lots', value: (r) => signed(r.profit - r.realized) },
  { label: 'Lots sold', value: (r) => fmt(r.roundTrips, 0) },
  { label: 'Fees paid', value: (r) => usd(r.fees) },
  { label: 'Most money in open lots', value: (r) => usd(r.maxDeployed) },
  { label: 'Worst fall from the peak', value: (r) => `${fmt(r.maxDrawdownPct, 1)}%` },
  { label: 'Days over the drawdown limit', value: (r) => fmt(r.guardDays, 0) },
  { label: 'Open lots at the end', value: (r) => fmt(r.openLots, 0) },
  { label: 'Open buys at the end', value: (r) => fmt(r.openBuys, 0) },
];

function ComparisonTable({ rows }: { rows: { label: string; yours: string; current: string }[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full max-w-2xl border-collapse">
        <thead>
          <tr>
            <td className={cellClass} />
            {[
              { label: 'Your settings', color: YOURS },
              { label: 'Current config', color: CURRENT },
            ].map((c) => (
              <th key={c.label} scope="col" className={cellClass}>
                <span
                  className="mr-2 inline-block h-2 w-2 rounded-full"
                  style={{ background: c.color }}
                />
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row" className="border border-neutral-700 px-2 py-1.5 text-left font-normal">
                {row.label}
              </th>
              <td className={cellClass}>{row.yours}</td>
              <td className={cellClass}>{row.current}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface Job {
  yours: Settings;
  mode: Mode;
  pastDays: number;
  seed: number;
  path: Record<PathKey, number>;
}

export default function Simulator({
  live,
  start,
  history,
  price,
  now,
}: {
  live: Settings;
  start: StartState;
  history: SimCandle[];
  price: number;
  now: number;
}) {
  const settings = useNumbers<NumberKey>(live, [...GRID_FIELDS, ...RISK_FIELDS]);
  const [extendBelow, setExtendBelow] = useState(live.extend_below);
  const [topUp, setTopUp] = useState(live.top_up);
  const path = useNumbers<PathKey>(
    {
      to: Math.round(price / 100) * 100,
      days: 180,
      swing: Number(dailySwingPct(history).toFixed(1)),
    },
    PATH_FIELDS,
  );
  const [mode, setMode] = useState<Mode>('today');
  const [pastDays, setPastDays] = useState(365);
  const [seed, setSeed] = useState(1);
  const [hover, setHover] = useState<number | null>(null);

  const yours: Settings = { ...settings.values, extend_below: extendBelow, top_up: topUp };
  const changed = (Object.keys(live) as (keyof Settings)[]).filter((k) => yours[k] !== live[k]);

  // All inputs as one string, so the simulations rerun only when a value really
  // changes, and may lag behind typing.
  const inputs: Job = { yours, mode, pastDays, seed, path: path.values };
  const job = useDeferredValue(JSON.stringify(inputs));

  const run = useMemo(() => {
    const j: Job = JSON.parse(job);
    if (j.mode === 'past') {
      const candles = history.slice(-j.pastDays);
      const first = candles[0].close;
      const end = candles[candles.length - 1].close;
      return {
        mode: j.mode,
        candles,
        yours: simulate(j.yours, candles, EMPTY_START, first),
        current: simulate(live, candles, EMPTY_START, first),
        budget: j.yours.budget_usd,
        hold: j.yours.budget_usd * (end / first - 1),
        many: null,
      };
    }
    // The first candle is the bot's next run at today's price. The path follows.
    const makePath = (n: number): SimCandle[] => [
      { ts: now, high: price, low: price, close: price },
      ...randomPath({
        from: price,
        to: j.path.to,
        days: Math.round(j.path.days),
        dailySwingPct: j.path.swing,
        seed: n,
        startTs: now,
      }),
    ];
    const profits = Array.from({ length: PATHS }, (_, i) => {
      const candles = makePath(i + 1);
      return {
        yours: simulate(j.yours, candles, start, price).profit,
        current: simulate(live, candles, start, price).profit,
      };
    });
    const candles = makePath(j.seed);
    return {
      mode: j.mode,
      candles,
      yours: simulate(j.yours, candles, start, price),
      current: simulate(live, candles, start, price),
      budget: j.yours.budget_usd,
      hold: null,
      many: {
        yours: profits.map((p) => p.yours),
        current: profits.map((p) => p.current),
        better: profits.filter((p) => p.yours > p.current + 0.005).length,
        worse: profits.filter((p) => p.yours < p.current - 0.005).length,
      },
    };
  }, [job, history, live, now, price, start]);

  const past = run.mode === 'past';
  const times = run.candles.map((c) => c.ts);
  const vetoes = (Object.keys(VETO_TEXT) as Veto[]).filter((k) => run.yours.vetoes[k] > 0);
  const many = run.many;

  return (
    <main className="grid gap-6 px-4 pb-8 lg:grid-cols-[360px_minmax(0,1fr)]">
      <div className="lg:col-span-2">
        <h1 className="text-xl font-semibold">Settings simulator</h1>
        <p className="text-neutral-300">
          Try grid settings against your current config. Nothing here is saved or sent to the bot.
        </p>
      </div>

      <div className="grid min-w-0 content-start gap-6">
        <fieldset className={boxClass}>
          <legend className="px-1 font-semibold">Price scenario</legend>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="mode"
              className="mt-1.5"
              checked={mode === 'today'}
              onChange={() => setMode('today')}
            />
            <span>
              From today, made-up prices
              <span className="block text-sm text-neutral-400">
                Starts with your {start.lots.length} open grid lots and BTC at {wholeUsd(price)}.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="mode"
              className="mt-1.5"
              checked={mode === 'past'}
              onChange={() => setMode('past')}
            />
            <span>
              Replay real past prices
              <span className="block text-sm text-neutral-400">
                Starts with the full budget and no lots.
              </span>
            </span>
          </label>

          {mode === 'today' ? (
            <>
              <div className="flex flex-wrap gap-2">
                {[-30, 0, 30, 80].map((move) => (
                  <button
                    key={move}
                    type="button"
                    className={buttonClass}
                    onClick={() =>
                      path.set(
                        PATH_FIELDS[0],
                        String(Math.round((price * (1 + move / 100)) / 100) * 100),
                      )
                    }
                  >
                    {move === 0 ? 'Flat' : `${move > 0 ? '+' : '−'}${Math.abs(move)}%`}
                  </button>
                ))}
              </div>
              {PATH_FIELDS.map((f) => (
                <NumberField
                  key={f.key}
                  field={f}
                  text={path.text[f.key]}
                  onChange={(t) => path.set(f, t)}
                />
              ))}
              <button
                type="button"
                className={buttonClass}
                onClick={() => setSeed((n) => (n % PATHS) + 1)}
              >
                Draw another path to the same price
              </button>
            </>
          ) : (
            <label className="flex items-center justify-between gap-3">
              Period
              <select
                value={pastDays}
                onChange={(e) => setPastDays(Number(e.target.value))}
                className="rounded-md border border-neutral-700 bg-neutral-950 px-2 py-1"
              >
                <option value={90}>Last 90 days</option>
                <option value={180}>Last 180 days</option>
                <option value={365}>Last 365 days</option>
                <option value={720}>Last 720 days</option>
              </select>
            </label>
          )}
        </fieldset>

        <fieldset className={boxClass}>
          <legend className="px-1 font-semibold">Grid</legend>
          {GRID_FIELDS.map((f) => (
            <NumberField
              key={f.key}
              field={f}
              text={settings.text[f.key]}
              live={live[f.key]}
              onChange={(t) => settings.set(f, t)}
            />
          ))}
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1.5"
              checked={extendBelow}
              onChange={(e) => setExtendBelow(e.target.checked)}
            />
            <span>
              Add buys below the lowest lot
              <span className="block text-sm text-neutral-400">
                Applies when every buy has filled and the price has dropped further. The live bot
                needs the extend_below change in bot/strategies.py first.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1.5"
              checked={topUp}
              onChange={(e) => setTopUp(e.target.checked)}
            />
            <span>
              Replace missing buys
              <span className="block text-sm text-neutral-400">
                A buy that a limit or Kraken left out of the ladder is placed again at its original
                price.
              </span>
            </span>
          </label>
        </fieldset>

        <fieldset className={boxClass}>
          <legend className="px-1 font-semibold">Limits and fees</legend>
          {RISK_FIELDS.map((f) => (
            <NumberField
              key={f.key}
              field={f}
              text={settings.text[f.key]}
              live={live[f.key]}
              onChange={(t) => settings.set(f, t)}
            />
          ))}
        </fieldset>
      </div>

      <div className="grid min-w-0 content-start gap-6">
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-800 p-4">
          {changed.length === 0 ? (
            <p>Your settings match the current config. Change one to compare them.</p>
          ) : (
            <>
              <div>
                <h2 className="font-semibold">Changed from strategy_config</h2>
                <ul>
                  {changed.map((k) => (
                    <li key={k}>
                      {CONFIG_PATH[k] ?? k}: {String(live[k])} → {String(yours[k])}
                    </li>
                  ))}
                </ul>
              </div>
              <button
                type="button"
                className={buttonClass}
                onClick={() => {
                  settings.reset();
                  setExtendBelow(live.extend_below);
                  setTopUp(live.top_up);
                }}
              >
                Reset to current config
              </button>
            </>
          )}
        </section>

        <LineChart
          title="Profit or loss since the start"
          times={times}
          series={[
            { label: 'Current config', color: CURRENT, values: run.current.pnl },
            { label: 'Your settings', color: YOURS, values: run.yours.pnl },
          ]}
          zeroLine
          format={wholeUsd}
          hover={hover}
          onHover={setHover}
        />
        <LineChart
          title={`${past ? '' : 'Made-up '}BTC price and the trades your settings make`}
          times={times}
          series={[{ label: 'BTC', color: '#a3a3a3', values: run.candles.map((c) => c.close) }]}
          markers={run.yours.fills.map((f) => ({ idx: f.idx, value: f.price, kind: f.side }))}
          format={wholeUsd}
          hover={hover}
          onHover={setHover}
        />

        <section className="grid gap-2">
          <h2 className="font-semibold">{past ? 'Results' : 'Results on this path'}</h2>
          <ComparisonTable
            rows={ROWS.map((r) => ({
              label: r.label,
              yours: r.value(run.yours),
              current: r.value(run.current),
            }))}
          />
          {run.hold !== null && (
            <p>
              For comparison, putting {wholeUsd(run.budget)} into BTC on day one and holding it:{' '}
              {signed(run.hold)} before fees.
            </p>
          )}
          <p>
            {past
              ? 'Buys your settings place on day one: '
              : 'New buys on the bot’s next run with your settings: '}
            {run.yours.firstBuys.length ? run.yours.firstBuys.map(wholeUsd).join(', ') : 'none'}.
          </p>
          {vetoes.length > 0 && (
            <p>
              Some buys your settings wanted were blocked by{' '}
              {vetoes.map((k) => VETO_TEXT[k]).join(' and ')}.
            </p>
          )}
        </section>

        {many && (
          <section className="grid gap-2">
            <h2 className="font-semibold">Results across {PATHS} random paths to the same price</h2>
            <p className="text-neutral-300">
              One path can be lucky. This repeats the test with the same end price, length and daily
              move.
            </p>
            <ComparisonTable
              rows={[
                { label: 'Bad case (1 in 10 is worse)', q: 0.1 },
                { label: 'Middle result', q: 0.5 },
                { label: 'Good case (1 in 10 is better)', q: 0.9 },
              ].map(({ label, q }) => ({
                label,
                yours: signed(quantile(many.yours, q)),
                current: signed(quantile(many.current, q)),
              }))}
            />
            {changed.length > 0 && (
              <p>
                {many.better + many.worse === 0
                  ? 'Your settings gave the same result as the current config on every path.'
                  : `Your settings did better on ${many.better} paths, worse on ${many.worse}, and the same on ${PATHS - many.better - many.worse}.`}
              </p>
            )}
          </section>
        )}

        <section className="text-sm text-neutral-400">
          <h2 className="font-semibold text-neutral-200">What this leaves out</h2>
          <ul className="list-disc pl-5">
            <li>
              It sees one high and one low per day, so repeat trades within a day are missed.
            </li>
            <li>It assumes orders fill in full at their price and the bot runs every day.</li>
            <li>It assumes Kraken never rejects or cancels a buy.</li>
            <li>It covers the grid only, not the old lots.</li>
            <li>The end price is your guess. The simulator does not predict BTC.</li>
          </ul>
        </section>
      </div>
    </main>
  );
}
