// lib/simulator.js
// Simulates a "parallel index portfolio" that experiences the same external cash
// flows as the real portfolio, so its value at any date is directly comparable
// in dollars. See spec §5.

const { membersOf } = require("./account-merges");
const { counterpartyAccount } = require("./account-id");
const { isFeeRow } = require("./classify");
const { loadBenchmarkSeries } = require("./benchmark-series");

// symbol / priceField / currency describe the Yahoo series to simulate against
// (see lib/benchmark-series.js); the series is converted to CAD before use.
//
// chargeFees: the portfolio's advisory fees (and the HST on them) are external
// outflows. By default the index portfolio does not pay them — an index investor
// wouldn't — so the gap between the two lines includes the cost of those fees.
// Pass true to withdraw them from the index portfolio as well.
async function simulateIndexPortfolio({
  symbol, priceField = "close", currency = "CAD", chargeFees = false, scope, db, yahooFinance,
}) {
  // 1. Determine the date range from holdings.
  const range = db.prepare(`
    SELECT MIN(as_of_date) AS minDate, MAX(as_of_date) AS maxDate FROM holdings
  `).get();
  if (!range || !range.minDate) {
    return { labels: [], data: [], cashFlows: [], feesExcludedCad: 0, startDate: null, endDate: null };
  }

  // 2. Fetch daily index closes over the range plus a small buffer.
  const startDate = new Date(`${range.minDate}T12:00:00Z`);
  startDate.setUTCDate(startDate.getUTCDate() - 7);
  const endDate = new Date(`${range.maxDate}T12:00:00Z`);
  endDate.setUTCDate(endDate.getUTCDate() + 2);

  const quotes = await loadBenchmarkSeries({
    source: symbol, priceField, currency, period1: startDate, period2: endDate, yahooFinance,
  });
  if (quotes.length === 0) {
    return { labels: [], data: [], cashFlows: [], feesExcludedCad: 0, startDate: range.minDate, endDate: range.maxDate };
  }

  // Helper: index close on a given date, falling back to the *next* trading day
  // (matches the "weekend cash flow uses next trading close" rule from the spec).
  const closeOnOrAfter = (dateStr) => {
    for (const q of quotes) if (q.date >= dateStr) return q;
    return quotes[quotes.length - 1];
  };
  // Helper: index close on a given date, falling back to the most recent *prior*
  // close (used for holdings snapshot dates so we always have a value).
  const closeOnOrBefore = (dateStr) => {
    let pick = null;
    for (const q of quotes) {
      if (q.date <= dateStr) pick = q;
      else break;
    }
    return pick || quotes[0];
  };

  // A per-account scope covers every account number merged into it.
  const members = scope === "all" ? [] : membersOf(db, scope);
  const inMembers = `account_number IN (${members.map(() => "?").join(", ")})`;

  // 3. Snapshot dates — determined first so snapshotDates[0] can serve as the
  //    exclusive lower bound for cash flows (flows on day 0 are already baked
  //    into startValue and must not be double-counted).
  const snapshotDates = db.prepare(`
    SELECT DISTINCT as_of_date FROM holdings
    ${scope === "all" ? "" : `WHERE ${inMembers}`}
    ORDER BY as_of_date ASC
  `).all(...members).map((r) => r.as_of_date);

  // 4. Build the cash-flow stream for the scope (strictly after snapshotDates[0]).
  let cashFlowRows;
  if (scope === "all") {
    cashFlowRows = db.prepare(`
      SELECT date, account_number, amount_cad, activity, description
      FROM cash_flows
      WHERE classification IN ('external_in', 'external_out')
        AND date > ? AND date <= ?
      ORDER BY date ASC
    `).all(snapshotDates[0], range.maxDate);
  } else {
    cashFlowRows = db.prepare(`
      SELECT date, account_number, amount_cad, activity, description, classification
      FROM cash_flows
      WHERE classification IN ('external_in', 'external_out', 'internal_transfer')
        AND ${inMembers}
        AND date > ? AND date <= ?
      ORDER BY date ASC
    `).all(...members, snapshotDates[0], range.maxDate)
      // Transfers between accounts merged into this scope move money within it.
      // Often only one leg is on file (the old account's activity ends at the
      // switch), so it would otherwise look like a deposit or withdrawal.
      .filter((cf) => cf.classification !== "internal_transfer"
        || !members.includes(counterpartyAccount(cf.description)));
  }

  // Fees stay out of the index portfolio unless asked for; report what was left out.
  let feesExcludedCad = 0;
  if (!chargeFees) {
    cashFlowRows = cashFlowRows.filter((cf) => {
      if (!isFeeRow(cf)) return true;
      feesExcludedCad += -cf.amount_cad;
      return false;
    });
  }

  // 5. Starting portfolio value and walk-forward.
  const startValueRow = db.prepare(`
    SELECT SUM(total_value) AS total FROM holdings
    WHERE as_of_date = ? ${scope === "all" ? "" : `AND ${inMembers}`}
  `).get(snapshotDates[0], ...members);
  const startValue = startValueRow?.total || 0;

  let units = startValue / closeOnOrBefore(snapshotDates[0]).close;
  const data = [];
  let cfIdx = 0;
  for (const snap of snapshotDates) {
    while (cfIdx < cashFlowRows.length && cashFlowRows[cfIdx].date <= snap) {
      const cf = cashFlowRows[cfIdx];
      const px = closeOnOrAfter(cf.date).close;
      units += cf.amount_cad / px;
      cfIdx++;
    }
    const value = units * closeOnOrBefore(snap).close;
    data.push(value.toFixed(2));
  }

  return {
    labels: snapshotDates,
    data,
    cashFlows: cashFlowRows.map((cf) => ({
      date: cf.date,
      account: cf.account_number,
      amount_cad: cf.amount_cad,
      activity: cf.activity,
      description: cf.description,
    })),
    feesExcludedCad: Number(feesExcludedCad.toFixed(2)),
    startDate: range.minDate,
    endDate: range.maxDate,
  };
}

module.exports = { simulateIndexPortfolio };
