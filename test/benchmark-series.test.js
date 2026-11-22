// test/benchmark-series.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { BENCHMARKS, loadBenchmarkSeries } = require("../lib/benchmark-series");

// seriesBySymbol: { SYMBOL: { 'YYYY-MM-DD': close | { close, adjclose } } }
function makeYahoo(seriesBySymbol) {
  const calls = [];
  return {
    calls,
    chart: async (symbol) => {
      calls.push(symbol);
      return {
        quotes: Object.entries(seriesBySymbol[symbol] || {}).sort().map(([d, v]) => ({
          date: new Date(`${d}T20:00:00Z`),
          ...(typeof v === "object" ? v : { close: v }),
        })),
      };
    },
  };
}

const window = { period1: new Date("2024-01-01"), period2: new Date("2024-01-10") };

test("CAD series is returned as-is without fetching FX", async () => {
  const yahoo = makeYahoo({ "XIC.TO": { "2024-01-02": 30, "2024-01-03": 31 } });
  const series = await loadBenchmarkSeries({ source: "XIC.TO", currency: "CAD", ...window, yahooFinance: yahoo });
  assert.deepEqual(series, [
    { date: "2024-01-02", close: 30 },
    { date: "2024-01-03", close: 31 },
  ]);
  assert.deepEqual(yahoo.calls, ["XIC.TO"]);
});

test("adjclose is used when asked for, falling back to close when missing", async () => {
  const yahoo = makeYahoo({
    "XIC.TO": {
      "2024-01-02": { close: 30, adjclose: 28 },
      "2024-01-03": { close: 31 },
    },
  });
  const series = await loadBenchmarkSeries({
    source: "XIC.TO", priceField: "adjclose", currency: "CAD", ...window, yahooFinance: yahoo,
  });
  assert.deepEqual(series.map((q) => q.close), [28, 31]);
});

test("USD series is converted to CAD with the FX close on or before each date", async () => {
  const yahoo = makeYahoo({
    "^SP500TR": { "2024-01-02": 100, "2024-01-03": 100, "2024-01-05": 110 },
    // No FX quote on 01-03 (uses 01-02); 01-05 has its own.
    "USDCAD=X": { "2024-01-02": 1.30, "2024-01-04": 1.40, "2024-01-05": 1.50 },
  });
  const series = await loadBenchmarkSeries({ source: "^SP500TR", currency: "USD", ...window, yahooFinance: yahoo });
  assert.deepEqual(series.map((q) => [q.date, Number(q.close.toFixed(2))]), [
    ["2024-01-02", 130],
    ["2024-01-03", 130],
    ["2024-01-05", 165],
  ]);
});

test("USD series with no FX quotes fails loudly rather than mixing currencies", async () => {
  const yahoo = makeYahoo({ "^SP500TR": { "2024-01-02": 100 } });
  await assert.rejects(
    loadBenchmarkSeries({ source: "^SP500TR", currency: "USD", ...window, yahooFinance: yahoo }),
    /USDCAD=X/,
  );
});

test("every benchmark names a total-return source and a supported currency", () => {
  for (const [symbol, b] of Object.entries(BENCHMARKS)) {
    assert.ok(b.source && b.basis && b.label, symbol);
    assert.ok(["close", "adjclose"].includes(b.priceField), symbol);
    assert.ok(["CAD", "USD"].includes(b.currency), symbol);
  }
});
