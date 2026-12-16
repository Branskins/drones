import type { SimCandle } from '@/lib/grid-sim';

export interface PriceData {
  askPrice: number;
  bidPrice: number;
  lastPrice: number;
  volume24h: number;
}

export interface TickerData {
  btc: PriceData;
  eth: PriceData;
}

function parseTicker(ticker: Record<string, string[]>): PriceData {
  return {
    askPrice: parseFloat(ticker.a[0]),
    bidPrice: parseFloat(ticker.b[0]),
    lastPrice: parseFloat(ticker.c[0]),
    volume24h: parseFloat(ticker.v[1]),
  };
}

export async function fetchPriceData(): Promise<TickerData> {
  const pairs = ['XBTUSD', 'ETHUSD'].join(',');
  const response = await fetch(
    `https://api.kraken.com/0/public/Ticker?pair=${pairs}`,
    { next: { revalidate: 30 } }
  );
  const data = await response.json();

  if (data.error && data.error.length > 0) {
    throw new Error(data.error.join(', '));
  }

  return {
    btc: parseTicker(data.result['XXBTZUSD']),
    eth: parseTicker(data.result['XETHZUSD']),
  };
}

/** Finished daily BTC candles, oldest first (Kraken serves about two years). */
export async function fetchDailyCandles(): Promise<SimCandle[]> {
  const response = await fetch(
    'https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1440',
    { next: { revalidate: 3600 } }
  );
  const data = await response.json();

  if (data.error && data.error.length > 0) {
    throw new Error(data.error.join(', '));
  }

  const rows = data.result['XXBTZUSD'] as [number, string, string, string, string][];
  // The last row is today's candle, which is still changing.
  return rows.slice(0, -1).map(([time, , high, low, close]) => ({
    ts: time * 1000,
    high: parseFloat(high),
    low: parseFloat(low),
    close: parseFloat(close),
  }));
}
