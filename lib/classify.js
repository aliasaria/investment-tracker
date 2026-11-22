// lib/classify.js
// Classifies an activity row into a cash-flow category.
// See docs/superpowers/specs/2026-05-24-portfolio-vs-index-with-cashflows-design.md §4.
//
// Classifications:
//   external_out      - money left the portfolio (withdrawal, wire, EFT, fees, taxes)
//   external_in       - money entered the portfolio (deposits)
//   internal_transfer - between two tracked accounts; whole-portfolio nets to zero, per-account is real
//   income            - dividends, interest, fund distributions, bond maturity, return of capital
//   trade             - intra-portfolio buy/sell; no net cash effect
//   fx                - intra-account currency conversion (CAD <-> USD); paired legs net to zero
//   other             - anything not yet recognized; surfaced in the UI for refinement

const EXTERNAL_OUT_PREFIXES = ["WHD", "WIR", "EFT", "PAY"]; // PAY - RRIF/retirement income paid out
const INTERNAL_TRANSFER_PREFIXES = ["CSP", "CON"];
const TRANSFERS_INTERNAL_PREFIXES = ["TFO", "TFI"]; // "Account Transfer To/From Account ..."
const TRANSFERS_FX_PREFIXES = ["TF6", "TRF"];       // intra-account FX legs

// The broker books an intra-account USD<->CAD conversion as a WHD/DEP pair whose
// description carries the conversion, e.g. "WHD - 100.00(u$ To C$ @0.7400)" on the USD
// side and "DEP - 74.00(u$ To C$ @1.3500)" on the CAD side. Neither leg is external.
const FX_CONVERSION_RE = /\(\s*[uc]\$\s*to\s*[uc]\$/i;

function descriptionPrefix(description) {
  // Descriptions look like "WHD - 12263.22(u$ ...)" — take the first whitespace-or-dash-delimited uppercase token.
  const trimmed = String(description || "").trim();
  const match = trimmed.match(/^([A-Z0-9]+)\b/);
  return match ? match[1] : "";
}

function classifyActivity({ activity, description }) {
  const a = String(activity || "").trim();
  const prefix = descriptionPrefix(description);

  if (a === "Withdrawals & De-Registrations" || a === "Deposits & Contributions") {
    if (FX_CONVERSION_RE.test(String(description || ""))) return "fx";
  }

  if (a === "Withdrawals & De-Registrations") {
    if (INTERNAL_TRANSFER_PREFIXES.includes(prefix)) return "internal_transfer";
    if (EXTERNAL_OUT_PREFIXES.includes(prefix)) return "external_out";
    return "other";
  }
  if (a === "Deposits & Contributions") return "external_in";

  // Real outflows the broker debits from your cash balance.
  if (a === "Fees" || a === "Taxes") return "external_out";

  // Income-like: cash that arrives in the account without a contemporaneous external deposit.
  // "Other" here is the broker's literal activity type — observed examples are bond maturity
  // proceeds (e.g. "TEN - Sample Corp Series Cl Notes ... C$916.26 Princ + C$ 9.16 Int").
  if (a === "Dividends" || a === "Interest") return "income";
  if (a === "Distribution" || a === "Return of Capital" || a === "Other") return "income";

  if (a === "Buy" || a === "Sell") return "trade";

  if (a === "Transfers") {
    if (TRANSFERS_INTERNAL_PREFIXES.includes(prefix)) return "internal_transfer";
    if (TRANSFERS_FX_PREFIXES.includes(prefix)) return "fx";
    return "other";
  }

  // Reorganization: "CIL - ... Cash In Lieu Of .5 ..." is the cash paid for fractional
  // shares after a spin-off/split — small, already reflected in holdings, so income.
  // Other corporate actions stay as 'other' — they're rare, and we want them visible
  // in the UI panel.
  if (a === "Reorganization" && prefix === "CIL") return "income";

  return "other";
}

// Fees the broker charges for running the account, plus the HST on them. Both the
// Activity CSV ("Fees", "Taxes" with an HST description) and PDF statements ("FEE",
// "HST") spell these differently. Other taxes — e.g. non-resident withholding on a
// distribution — are not fees. Used by the simulator to keep advisory costs out of
// the index portfolio; the rows themselves remain `external_out`.
const FEE_ACTIVITIES = ["fees", "fee", "hst"];

function isFeeRow({ activity, description }) {
  const a = String(activity || "").trim().toLowerCase();
  if (FEE_ACTIVITIES.includes(a)) return true;
  return a === "taxes" && /\bhst\b/i.test(String(description || ""));
}

module.exports = { classifyActivity, isFeeRow };
