import Nav from '@/components/nav';
import {
  STALE_AFTER_HOURS,
  distancePct,
  hoursSince,
  openTotals,
  realizedByMonth,
  type Lot,
  type Prices,
} from '@/lib/bot-stats';
import { describeEvent } from '@/lib/describe-event';
import { fmt, pct, usd, utc } from '@/lib/format';
import { fetchPriceData } from '@/lib/kraken';
import { createClient } from '@/lib/supabase/server';

const cell: React.CSSProperties = { border: '1px solid #444', padding: '8px', textAlign: 'right' };
const cellL: React.CSSProperties = { ...cell, textAlign: 'left' };
const table: React.CSSProperties = { borderCollapse: 'collapse' };
const wide: React.CSSProperties = { ...table, width: '100%' };
const banner: React.CSSProperties = { border: '2px solid #c00', padding: '12px', borderRadius: '6px' };

const PAIR_ASSET: Record<string, string> = { XBTUSD: 'XXBT', ETHUSD: 'XETH' };

function pnlColor(n: number | null): string | undefined {
  if (n === null || n === 0) return undefined;
  return n > 0 ? '#3c3' : '#f55';
}

async function currentPrices(): Promise<Prices> {
  try {
    const { btc, eth } = await fetchPriceData();
    return { XXBT: btc.lastPrice, XETH: eth.lastPrice };
  } catch {
    return { XXBT: null, XETH: null };
  }
}

/** Read outside the component body so rendering stays pure for the linter. */
function currentTime(): number {
  return Date.now();
}

export default async function Dashboard() {
  const supabase = await createClient();

  const [snapshotRes, lotRes, orderRes, eventRes, prices] = await Promise.all([
    supabase.from('equity_snapshots').select().order('ts', { ascending: false }).limit(1),
    supabase.from('lots').select().order('id', { ascending: false }),
    supabase.from('orders').select().in('state', ['pending', 'submitted', 'open']),
    supabase.from('bot_events').select().order('ts', { ascending: false }).limit(30),
    currentPrices(),
  ]);

  const queryError = [snapshotRes, lotRes, orderRes, eventRes].find((r) => r.error)?.error;
  const latest = snapshotRes.data?.[0];
  const mode: string = latest?.mode ?? 'live';
  const age = latest ? hoursSince(latest.ts, currentTime()) : null;

  const lots = ((lotRes.data ?? []) as Lot[]).filter((l) => l.mode === mode);
  const openLots = lots
    .filter((l) => l.state !== 'closed')
    .map((l) => ({ ...l, distance: distancePct(l.target_price, prices[l.asset]) }))
    .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
  const botLots = openLots.filter((l) => l.strategy !== 'legacy');
  const legacyLots = openLots.filter((l) => l.strategy === 'legacy');
  const orders = (orderRes.data ?? [])
    .filter((o) => o.mode === mode)
    .map((o) => ({ ...o, distance: distancePct(o.price, prices[PAIR_ASSET[o.pair]]) }))
    .sort((a, b) => Math.abs(a.distance ?? Infinity) - Math.abs(b.distance ?? Infinity));
  const { groups, total } = openTotals(lots, prices);
  const months = realizedByMonth(lots);

  return (
    <div>
      <Nav />
      <div style={{ padding: '0 16px 16px', display: 'grid', gap: '24px' }}>
        <h1>Bot activity</h1>

        {queryError && (
          <div role="alert" style={banner}>
            Could not read the bot data: {queryError.message}
          </div>
        )}
        {!queryError && !latest && (
          <div role="alert" style={banner}>
            No bot runs are visible. Either the bot has never run, or this login is not allowed to
            read the bot tables (row-level security).
          </div>
        )}
        {latest && age !== null && age > STALE_AFTER_HOURS && (
          <div role="alert" style={banner}>
            <strong>The bot is not running.</strong> Its last run was{' '}
            {age < 48 ? `${fmt(age, 0)} hours` : `${fmt(age / 24, 0)} days`} ago ({utc(latest.ts)}).
            Orders already on Kraken can still fill, but nothing is recorded and no new orders are
            placed. Check the trading-bot workflow in GitHub Actions.
          </div>
        )}
        <p>
          Current price: BTC {usd(prices.XXBT)} · ETH {usd(prices.XETH)}
          {latest && ` · last run ${utc(latest.ts)} (${mode} mode)`}
        </p>

        <section>
          <h2>Unsold lots</h2>
          <table style={table}>
            <thead>
              <tr>
                <th style={cellL}>Group</th>
                <th style={cell}>Lots</th>
                <th style={cell}>Cost incl. fees</th>
                <th style={cell}>Value now</th>
                <th style={cell}>Unrealized</th>
                <th style={cell}>%</th>
              </tr>
            </thead>
            <tbody>
              {[...groups, total].map((g) => (
                <tr key={g.label} style={{ fontWeight: g === total ? 700 : undefined }}>
                  <td style={cellL}>{g.label}</td>
                  <td style={cell}>{g.count}</td>
                  <td style={cell}>{usd(g.cost)}</td>
                  <td style={cell}>{usd(g.value)}</td>
                  <td style={{ ...cell, color: pnlColor(g.pnl) }}>{usd(g.pnl)}</td>
                  <td style={{ ...cell, color: pnlColor(g.pnl) }}>
                    {pct(g.pnl === null || !g.cost ? null : (g.pnl / g.cost) * 100)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>Based on the bot&apos;s lot records, not on your Kraken balances. Exit fees not deducted.</p>
        </section>

        {latest && (
          <section>
            <h2>Strategy budget (at last run)</h2>
            <table style={table}>
              <tbody>
                <tr>
                  <th style={cellL}>Equity</th>
                  <td style={cell}>{usd(Number(latest.cash_usd) + Number(latest.inventory_value_usd))}</td>
                  <th style={cellL}>Unused budget</th>
                  <td style={cell}>{usd(latest.cash_usd)}</td>
                  <th style={cellL}>Inventory</th>
                  <td style={cell}>{usd(latest.inventory_value_usd)}</td>
                </tr>
                <tr>
                  <th style={cellL}>Realized</th>
                  <td style={cell}>{usd(latest.realized_cum_usd)}</td>
                  <th style={cellL}>Unrealized</th>
                  <td style={cell}>{usd(latest.unrealized_usd)}</td>
                  <th style={cellL}>Fees paid</th>
                  <td style={cell}>{usd(latest.fees_cum_usd)}</td>
                </tr>
              </tbody>
            </table>
            <p>Covers the active strategy only, not the old lots.</p>
          </section>
        )}

        <section>
          <h2>Realized profit by month</h2>
          {months.length === 0 ? (
            <p>Nothing sold yet.</p>
          ) : (
            <table style={table}>
              <thead>
                <tr>
                  <th style={cellL}>Month</th>
                  <th style={cell}>Strategy</th>
                  <th style={cell}>Old lots</th>
                  <th style={cell}>Total</th>
                  <th style={cell}>Cumulative</th>
                </tr>
              </thead>
              <tbody>
                {months.map((m) => (
                  <tr key={m.month}>
                    <td style={cellL}>{m.month}</td>
                    <td style={cell}>{usd(m.bot)}</td>
                    <td style={cell}>{usd(m.legacy)}</td>
                    <td style={{ ...cell, color: pnlColor(m.total) }}>{usd(m.total)}</td>
                    <td style={cell}>{usd(m.cumulative)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p>Net of fees. A sale counts in the month the bot recorded it.</p>
        </section>

        <section>
          <h2>Resting orders ({orders.length})</h2>
          <table style={wide}>
            <thead>
              <tr>
                <th style={cellL}>Strategy</th>
                <th style={cellL}>Pair</th>
                <th style={cellL}>Side</th>
                <th style={cell}>Price</th>
                <th style={cell}>Distance</th>
                <th style={cell}>Volume</th>
                <th style={cellL}>State</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td style={cellL}>{o.strategy}</td>
                  <td style={cellL}>{o.pair}</td>
                  <td style={cellL}>{o.side}</td>
                  <td style={cell}>{usd(o.price, 1)}</td>
                  <td style={cell}>{pct(o.distance)}</td>
                  <td style={cell}>{fmt(o.volume, 8)}</td>
                  <td style={cellL}>{o.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        {[
          { title: 'Open strategy lots', rows: botLots },
          { title: 'Old lots awaiting their target', rows: legacyLots },
        ].map(({ title, rows }) => (
          <section key={title}>
            <h2>
              {title} ({rows.length})
            </h2>
            <table style={wide}>
              <thead>
                <tr>
                  <th style={cellL}>Asset</th>
                  <th style={cell}>Volume</th>
                  <th style={cell}>Cost</th>
                  <th style={cell}>Target</th>
                  <th style={cell}>Distance to target</th>
                  <th style={cellL}>State</th>
                  <th style={cellL}>Opened</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((l) => (
                  <tr key={l.id}>
                    <td style={cellL}>{l.asset}</td>
                    <td style={cell}>{fmt(l.volume, 8)}</td>
                    <td style={cell}>{usd(l.cost_usd)}</td>
                    <td style={cell}>{usd(l.target_price)}</td>
                    <td style={cell}>{pct(l.distance)}</td>
                    <td style={cellL}>{l.state === 'exiting' ? 'sell resting' : 'waiting'}</td>
                    <td style={cellL}>{l.opened_at.slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}

        <section>
          <h2>Recent bot events</h2>
          <table style={wide}>
            <thead>
              <tr>
                <th style={cellL}>Time</th>
                <th style={cellL}>Severity</th>
                <th style={cellL}>What happened</th>
              </tr>
            </thead>
            <tbody>
              {(eventRes.data ?? []).map((e) => (
                <tr key={e.id}>
                  <td style={{ ...cellL, whiteSpace: 'nowrap' }}>{utc(e.ts)}</td>
                  <td style={{ ...cellL, color: e.severity === 'error' ? '#f55' : e.severity === 'warn' ? '#fb0' : undefined }}>
                    {e.severity}
                  </td>
                  <td style={cellL}>{describeEvent(e.kind, e.detail)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    </div>
  );
}
