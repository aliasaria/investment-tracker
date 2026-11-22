// test/simulator.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { simulateIndexPortfolio } = require("../lib/simulator");
const { ensureSchema: ensureMergesSchema, mergeAccounts } = require("../lib/account-merges");

function setupDb({ holdings, cashFlows }) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE holdings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      as_of_date TEXT, upload_timestamp TEXT, account_number TEXT,
      symbol TEXT, name TEXT, product_type TEXT, total_value REAL
    );
    CREATE TABLE cash_flows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT, account_number TEXT, amount_cad REAL, amount_original REAL,
      currency_original TEXT, fx_rate REAL, activity TEXT, description TEXT,
      classification TEXT, source_upload_timestamp TEXT,
      UNIQUE(date, account_number, amount_original, description)
    );
  `);
  ensureMergesSchema(db);
  const ih = db.prepare("INSERT INTO holdings (as_of_date, upload_timestamp, account_number, total_value) VALUES (?, '', ?, ?)");
  for (const h of holdings) ih.run(h.date, h.account, h.value);
  const ic = db.prepare(`INSERT INTO cash_flows (date, account_number, amount_cad, amount_original, currency_original, activity, description, classification, source_upload_timestamp)
                         VALUES (?, ?, ?, ?, 'CAD', ?, ?, ?, '')`);
  for (const c of cashFlows) ic.run(c.date, c.account, c.amount, c.amount, c.activity || "", c.description || "", c.classification);
  return db;
}

function makeYahoo(quotesByDate) {
  // quotesByDate: { 'YYYY-MM-DD': closePrice }
  return {
    chart: async () => ({
      quotes: Object.entries(quotesByDate)
        .sort()
        .map(([d, close]) => ({ date: new Date(`${d}T20:00:00Z`), close })),
    }),
  };
}

test("simulator with no cash flows: index portfolio tracks the index ratio", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 100000 },
      { date: "2024-06-01", account: "A", value: 0 },
    ],
    cashFlows: [],
  });
  const yahoo = makeYahoo({ "2024-01-01": 100, "2024-06-01": 200 });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "all", db, yahooFinance: yahoo,
  });

  // Start units: 100000/100 = 1000. End value: 1000 * 200 = 200000.
  assert.equal(result.data[0], "100000.00");
  assert.equal(result.data[result.data.length - 1], "200000.00");
});

test("simulator: $100k start, index doubles, $20k withdrawal at midpoint when index = 1.5x", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 100000 },
      { date: "2024-12-31", account: "A", value: 0 },
    ],
    cashFlows: [
      { date: "2024-06-01", account: "A", amount: -20000, classification: "external_out" },
    ],
  });
  const yahoo = makeYahoo({
    "2024-01-01": 100,
    "2024-06-01": 150,
    "2024-12-31": 200,
  });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "all", db, yahooFinance: yahoo,
  });

  // Units start = 1000. After withdrawal: 1000 - 20000/150 = 1000 - 133.33... = 866.66...
  // End value = 866.66... * 200 = 173333.33
  const end = parseFloat(result.data[result.data.length - 1]);
  assert.ok(Math.abs(end - 173333.33) < 1, `expected ~173333.33, got ${end}`);
  assert.equal(result.cashFlows.length, 1);
  assert.equal(result.cashFlows[0].amount_cad, -20000);
});

test("whole-portfolio scope ignores internal_transfer flows", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 100000 },
      { date: "2024-12-31", account: "A", value: 0 },
    ],
    cashFlows: [
      { date: "2024-06-01", account: "A", amount: -10000, classification: "internal_transfer" },
    ],
  });
  const yahoo = makeYahoo({ "2024-01-01": 100, "2024-06-01": 150, "2024-12-31": 200 });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "all", db, yahooFinance: yahoo,
  });

  // Internal transfer ignored => same as no-cash-flow case: end = 200000.
  assert.equal(parseFloat(result.data[result.data.length - 1]).toFixed(2), "200000.00");
});

test("per-account scope counts internal_transfer for the chosen account", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 100000 },
      { date: "2024-12-31", account: "A", value: 0 },
    ],
    cashFlows: [
      { date: "2024-06-01", account: "A", amount: -10000, classification: "internal_transfer" },
    ],
  });
  const yahoo = makeYahoo({ "2024-01-01": 100, "2024-06-01": 150, "2024-12-31": 200 });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "A", db, yahooFinance: yahoo,
  });

  // Units: 1000 - 10000/150 = 933.33... -> end = 933.33*200 = 186666.67
  const end = parseFloat(result.data[result.data.length - 1]);
  assert.ok(Math.abs(end - 186666.67) < 1, `expected ~186666.67, got ${end}`);
});

test("cash flow on the first snapshot date is not double-counted", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 100000 },
      { date: "2024-12-31", account: "A", value: 0 },
    ],
    cashFlows: [
      // Same date as first snapshot — already reflected in the 100k startValue.
      { date: "2024-01-01", account: "A", amount: -10000, classification: "external_out" },
    ],
  });
  const yahoo = makeYahoo({ "2024-01-01": 100, "2024-12-31": 200 });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "all", db, yahooFinance: yahoo,
  });

  // Seed units = 100000 / 100 = 1000 (the 10k withdrawal is already baked into startValue).
  // End value = 1000 * 200 = 200000. NOT 1000 - 100 = 900 units -> 180000.
  assert.equal(parseFloat(result.data[result.data.length - 1]).toFixed(2), "200000.00");
});

test("income (dividends) is excluded from whole-portfolio simulation", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 100000 },
      { date: "2024-12-31", account: "A", value: 0 },
    ],
    cashFlows: [
      { date: "2024-06-01", account: "A", amount: 5000, classification: "income" },
    ],
  });
  const yahoo = makeYahoo({ "2024-01-01": 100, "2024-06-01": 150, "2024-12-31": 200 });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "all", db, yahooFinance: yahoo,
  });

  // Income ignored => same as no-cash-flow case: end = 200000.
  assert.equal(parseFloat(result.data[result.data.length - 1]).toFixed(2), "200000.00");
});

test("cash flow on a non-trading day uses the next available trading close", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 100000 },
      { date: "2024-01-10", account: "A", value: 0 },
    ],
    cashFlows: [
      { date: "2024-01-06", account: "A", amount: -10000, classification: "external_out" }, // Saturday
    ],
  });
  const yahoo = makeYahoo({
    "2024-01-01": 100,
    "2024-01-05": 100, // Fri
    "2024-01-08": 100, // Mon — next trading day after Sat 1/6
    "2024-01-10": 110,
  });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "all", db, yahooFinance: yahoo,
  });

  // Units: 100000/100 - 10000/100 = 900. End: 900 * 110 = 99000.
  const end = parseFloat(result.data[result.data.length - 1]);
  assert.ok(Math.abs(end - 99000) < 1);
});

test("per-account scope includes accounts merged into it", async () => {
  // OLD is closed and re-opened as NEW; NEW starts with the transferred value.
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "OLD", value: 1000 },
      { date: "2024-06-01", account: "NEW", value: 2500 },
      { date: "2024-01-01", account: "OTHER", value: 9999 },
    ],
    cashFlows: [
      { date: "2024-03-01", account: "OLD", amount: 500, classification: "external_in" },
      { date: "2024-03-01", account: "OTHER", amount: 777, classification: "external_in" },
    ],
  });
  mergeAccounts(db, "OLD", "NEW");
  const yahoo = makeYahoo({ "2024-01-01": 100, "2024-03-01": 100, "2024-06-01": 200 });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "NEW", db, yahooFinance: yahoo,
  });

  // Start: 1000/100 = 10 units; +500/100 = 15 units; at 200 -> 3000.
  assert.deepEqual(result.labels, ["2024-01-01", "2024-06-01"]);
  assert.deepEqual(result.data, ["1000.00", "3000.00"]);
  assert.equal(result.cashFlows.length, 1);
});

test("per-account scope ignores transfers between accounts merged into it", async () => {
  // Accounts 10000001 (old) and 20000002 (new) are merged; 30000003 is separate.
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "10000001", value: 1000 },
      { date: "2024-06-01", account: "20000002", value: 1000 },
    ],
    cashFlows: [
      // Only the receiving leg of the old -> new move is on file.
      { date: "2024-03-01", account: "20000002", amount: 400, classification: "internal_transfer",
        description: "TFI - Account Transfer From Account 100-00001-01" },
      // A transfer out to an unmerged account is real at per-account scope.
      { date: "2024-04-01", account: "20000002", amount: -100, classification: "internal_transfer",
        description: "TFO - Account Transfer To Account 300-00003-03" },
    ],
  });
  mergeAccounts(db, "10000001", "20000002");
  const yahoo = makeYahoo({ "2024-01-01": 100, "2024-03-01": 100, "2024-04-01": 100, "2024-06-01": 100 });

  const result = await simulateIndexPortfolio({
    symbol: "^GSPC", scope: "20000002", db, yahooFinance: yahoo,
  });

  // Flat index: 1000 start, -100 to the other account, the internal 400 ignored.
  assert.deepEqual(result.data, ["1000.00", "900.00"]);
  assert.deepEqual(result.cashFlows.map((cf) => cf.amount_cad), [-100]);
});

test("fees are left out of the index portfolio unless chargeFees is set", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 100000 },
      { date: "2024-12-31", account: "A", value: 0 },
    ],
    cashFlows: [
      { date: "2024-06-01", account: "A", amount: -1000, classification: "external_out",
        activity: "Fees", description: "FCH - Managed Account Fee As Of 06/01/24" },
      { date: "2024-06-01", account: "A", amount: -130, classification: "external_out",
        activity: "Taxes", description: "HST - Managed Account Fee As Of 06/01/24" },
      { date: "2024-06-01", account: "A", amount: -10000, classification: "external_out",
        activity: "Withdrawals & De-Registrations", description: "WIR - Wire Transfer" },
    ],
  });
  const yahoo = makeYahoo({ "2024-01-01": 100, "2024-06-01": 100, "2024-12-31": 100 });

  const free = await simulateIndexPortfolio({ symbol: "^GSPC", scope: "all", db, yahooFinance: yahoo });
  assert.equal(free.data[free.data.length - 1], "90000.00");
  assert.equal(free.feesExcludedCad, 1130);
  assert.deepEqual(free.cashFlows.map((cf) => cf.amount_cad), [-10000]);

  const charged = await simulateIndexPortfolio({
    symbol: "^GSPC", chargeFees: true, scope: "all", db, yahooFinance: yahoo,
  });
  assert.equal(charged.data[charged.data.length - 1], "88870.00");
  assert.equal(charged.feesExcludedCad, 0);
  assert.equal(charged.cashFlows.length, 3);
});

test("USD benchmark is converted to CAD, so a currency move shows up in the index line", async () => {
  const db = setupDb({
    holdings: [
      { date: "2024-01-01", account: "A", value: 130000 },
      { date: "2024-12-31", account: "A", value: 0 },
    ],
    cashFlows: [],
  });
  // Index is flat in USD; USD strengthens from 1.30 to 1.43 CAD.
  const yahoo = {
    chart: async (symbol) => ({
      quotes: Object.entries(symbol === "USDCAD=X"
        ? { "2024-01-01": 1.30, "2024-12-31": 1.43 }
        : { "2024-01-01": 100, "2024-12-31": 100 })
        .map(([d, close]) => ({ date: new Date(`${d}T20:00:00Z`), close })),
    }),
  };

  const result = await simulateIndexPortfolio({
    symbol: "^SP500TR", currency: "USD", scope: "all", db, yahooFinance: yahoo,
  });
  assert.deepEqual(result.data, ["130000.00", "143000.00"]);
});
