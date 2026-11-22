// lib/benchmark-series.js
// Loads a benchmark's daily price series in CAD, on a total-return basis.
//
// Two things make a raw index quote an unfair yardstick for a CAD portfolio whose
// value already includes the dividends it received:
//   - Price indexes (^GSPC, ^GSPTSE, ...) earn no dividends. Each benchmark therefore
//     names a total-return source: a total-return index where Yahoo carries one,
//     otherwise an index ETF read at its dividend-adjusted close.
//   - US series are quoted in USD. They are converted with the daily USDCAD=X close
//     so currency moves hit the benchmark the same way they hit the portfolio.

const BENCHMARKS = {
  "^GSPC": {
    label: "S&P 500", color: "#E74C3C",
    source: "^SP500TR", priceField: "close", currency: "USD",
    basis: "S&P 500 Total Return index, in CAD",
  },
  "^IXIC": {
    label: "NASDAQ", color: "#2ECC71",
    source: "^XCMP", priceField: "close", currency: "USD",
    basis: "NASDAQ Composite Total Return index, in CAD",
  },
  "^GSPTSE": {
    label: "S&P/TSX", color: "#9B59B6",
    source: "XIC.TO", priceField: "adjclose", currency: "CAD",
    basis: "XIC ETF with dividends reinvested",
  },
  "^DJI": {
    label: "Dow Jones", color: "#E67E22",
    source: "DIA", priceField: "adjclose", currency: "USD",
    basis: "DIA ETF with dividends reinvested, in CAD",
  },
};

const FX_SYMBOL = "USDCAD=X";

function toSeries(fetched, priceField) {
  return (fetched?.quotes || [])
    .map((q) => ({
      date: q.date.toISOString().slice(0, 10),
      // adjclose can be absent on a fresh quote; the raw close is the best stand-in.
      close: priceField === "adjclose" && q.adjclose != null ? q.adjclose : q.close,
    }))
    .filter((q) => q.close != null)
    .sort((a, b) => a.date.localeCompare(b.date));
}

// Returns [{ date: 'YYYY-MM-DD', close: <CAD> }] sorted ascending.
async function loadBenchmarkSeries({
  source, priceField = "close", currency = "CAD", period1, period2, yahooFinance,
}) {
  const opts = { period1, period2, interval: "1d" };
  const quotes = toSeries(await yahooFinance.chart(source, opts), priceField);
  if (currency === "CAD" || quotes.length === 0) return quotes;
  if (currency !== "USD") throw new Error(`Unsupported benchmark currency: ${currency}`);

  // Start the FX window a week early so the first quote has a prior rate.
  const fxStart = new Date(new Date(period1).getTime() - 7 * 86400000);
  const fx = toSeries(await yahooFinance.chart(FX_SYMBOL, { ...opts, period1: fxStart }), "close");
  if (fx.length === 0) throw new Error(`No ${FX_SYMBOL} quotes available to convert ${source} to CAD`);

  // Each quote uses the latest FX close on or before its date (first rate if none).
  let i = 0;
  return quotes.map((q) => {
    while (i + 1 < fx.length && fx[i + 1].date <= q.date) i++;
    return { date: q.date, close: q.close * fx[i].close };
  });
}

module.exports = { BENCHMARKS, FX_SYMBOL, loadBenchmarkSeries };
