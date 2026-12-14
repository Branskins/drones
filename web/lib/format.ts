export function fmt(n: number | string | null | undefined, digits = 2): string {
  if (n === null || n === undefined) return '—';
  return Number(n).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function usd(n: number | string | null | undefined, digits = 2): string {
  if (n === null || n === undefined) return '—';
  const value = Number(n);
  return `${value < 0 ? '−' : ''}$${fmt(Math.abs(value), digits)}`;
}

export function pct(n: number | null): string {
  if (n === null) return '—';
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${fmt(Math.abs(n), 1)}%`;
}

/** Server-rendered times are labelled UTC, so they read the same wherever the app runs. */
export function utc(ts: string): string {
  return `${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
