// Preloaded into the dev server with NODE_OPTIONS: answers Kraken's public
// endpoints from the tracked candle files, so pages render without the network.
const fs = require('node:fs');
const path = require('node:path');

function candles(pair) {
  const file = path.join(__dirname, '../../../backtest/data', `${pair}_1440.csv`);
  return fs.readFileSync(file, 'utf8').trim().split('\n').slice(1).map((line) => {
    const [ts, open, high, low, close, volume] = line.split(',');
    return [Date.parse(ts) / 1000, open, high, low, close, close, volume, 1];
  });
}

function answer(url) {
  if (url.pathname.endsWith('/OHLC')) {
    const rows = candles('XBTUSD');
    return { XXBTZUSD: [...rows, rows.at(-1)] }; // the app drops the last row
  }
  const ticker = (price) => ({ a: [price], b: [price], c: [price], v: ['1', '1'] });
  return {
    XXBTZUSD: ticker(process.env.FAKE_BTC_PRICE || candles('XBTUSD').at(-1)[4]),
    XETHZUSD: ticker(candles('ETHUSD').at(-1)[4]),
  };
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input.url ?? input);
  if (url.hostname !== 'api.kraken.com') return realFetch(input, init);
  return Response.json({ error: [], result: answer(url) });
};
