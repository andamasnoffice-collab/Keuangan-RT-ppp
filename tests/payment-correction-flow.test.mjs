import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Execute the real correction function with a deterministic RTDB adapter.
// Firebase Rules and atomic PATCH behavior are independently exercised by
// firebase-emulator.test.mjs; this harness verifies the complete business flow.
function loadCorrection(database) {
  let auditSequence = 0;
  const source = readFileSync(new URL("../assets/js/payment-corrections.js", import.meta.url), "utf8")
    .replace(/^import .*;\s*$/gm, "")
    .replace("export async function correctFixedPaymentMonth", "async function correctFixedPaymentMonth");
  const read = async path => {
    const value = path.split("/").reduce((node, key) => node == null ? undefined : node[key], database);
    return value == null ? null : structuredClone(value);
  };
  const ref = (_db, path) => ({ path });
  const push = () => ({ key: "audit_test_" + (++auditSequence) });
  const writeAndVerify = async updates => {
    // Model one atomic multi-location update: validate the complete update set
    // before applying any path, then apply all writes together.
    const operations = Object.entries(updates).map(([path, value]) => ({ path: path.split("/"), value }));
    for (const op of operations) {
      if (!op.path.length || op.path.some(part => !part)) throw new Error("Invalid RTDB path");
    }
    for (const { path, value } of operations) {
      let node = database;
      for (const key of path.slice(0, -1)) node = node[key] ||= {};
      if (value === null) delete node[path.at(-1)];
      else node[path.at(-1)] = structuredClone(value);
    }
  };
  return new Function("db", "ref", "push", "read", "writeAndVerify", "refreshPublicSnapshotSafely",
    source + "\nreturn correctFixedPaymentMonth;")(
      {}, ref, push, read, writeAndVerify, async () => {}
    );
}

function fixture() {
  const householdId = "house_01";
  const paymentId = "payment_multi_month";
  const paymentPeriod = "2026-12";
  const novemberTx = "tx_november";
  const decemberTx = "tx_december";
  const amount = 100000;
  const monthNames = {
    "2026-11": new Intl.DateTimeFormat("id-ID", { month: "long", year: "numeric" }).format(new Date(2026, 10, 1)),
    "2026-12": new Intl.DateTimeFormat("id-ID", { month: "long", year: "numeric" }).format(new Date(2026, 11, 1))
  };
  const line = (account, debit, credit, billPeriod, extra = {}) => ({
    account, debit, credit, category: "kas", billPeriod, ...extra
  });
  const database = {
    payment_lookup: {
      [householdId]: {
        "2026-11": { kas: { [paymentId]: paymentPeriod } },
        "2026-12": { kas: { [paymentId]: paymentPeriod } }
      }
    },
    bills: {
      "2026-11": { [householdId]: { kas: { amount, paidAmount: amount, remaining: 0, status: "paid" } } },
      "2026-12": { [householdId]: { kas: { amount, paidAmount: amount, remaining: 0, status: "paid" } } }
    },
    category_balances: { kas: { balance: amount * 2, income: amount * 2 } },
    arrearsLedger: { [householdId]: { "2026-11": { kas: 0 }, "2026-12": { kas: 0 } } },
    paymentsByMonth: {
      [paymentPeriod]: {
        [paymentId]: {
          id: paymentId, householdId, period: paymentPeriod, cashReceived: amount * 2,
          appliedToBills: amount * 2,
          items: [
            { cat: "kas", period: "2026-11", cash: amount, applied: amount, depositUsed: 0, surplus: 0 },
            { cat: "kas", period: "2026-12", cash: amount, applied: amount, depositUsed: 0, surplus: 0 }
          ]
        }
      }
    },
    transactionsByMonth: {
      [paymentPeriod]: {
        [novemberTx]: {
          id: novemberTx, type: "payment", category: "kas", amount, householdId,
          referenceId: paymentId, description: "Pelunasan Kas RT bulan " + monthNames["2026-11"]
        },
        [decemberTx]: {
          id: decemberTx, type: "payment", category: "kas", amount, householdId,
          referenceId: paymentId, description: "Pelunasan Kas RT bulan " + monthNames["2026-12"]
        }
      }
    },
    journal_entries: {
      ["payment_" + paymentId]: {
        id: "payment_" + paymentId, sourceType: "payment",
        lines: [
          line("asset.cash.kas", amount, 0, "2026-11"),
          line("asset.receivable.kas", 0, amount, "2026-11", { householdId }),
          line("asset.cash.kas", amount, 0, "2026-12"),
          line("asset.receivable.kas", 0, amount, "2026-12", { householdId })
        ],
        totals: { debit: amount * 2, credit: amount * 2 }
      }
    },
    financeSummaryByMonth: {
      [paymentPeriod]: {
        income: amount * 2,
        byCategory: { kas: { income: amount * 2 } },
        incomeItems: {
          [novemberTx]: { amount, category: "kas" },
          [decemberTx]: { amount, category: "kas" }
        },
        applied: { [novemberTx]: true, [decemberTx]: true }
      }
    }
  };
  return { database, householdId, paymentId, novemberTx, decemberTx, amount };
}

test("correcting one month in a multi-month payment preserves the other month end-to-end", async () => {
  const f = fixture();
  const correct = loadCorrection(f.database);
  await correct({
    householdId: f.householdId, category: "kas", billPeriod: "2026-11",
    reason: "Salah input bulan", recordedBy: "admin-test"
  });

  const db = f.database;
  assert.equal(db.bills["2026-11"][f.householdId].kas.paidAmount, 0);
  assert.equal(db.bills["2026-11"][f.householdId].kas.remaining, f.amount);
  assert.equal(db.bills["2026-11"][f.householdId].kas.status, "unpaid");
  assert.equal(db.arrearsLedger[f.householdId]["2026-11"].kas, f.amount);
  assert.equal(db.arrearsSummary[f.householdId].kas, f.amount);

  assert.equal(db.bills["2026-12"][f.householdId].kas.paidAmount, f.amount);
  assert.equal(db.bills["2026-12"][f.householdId].kas.remaining, 0);
  assert.equal(db.arrearsLedger[f.householdId]["2026-12"].kas, 0);

  assert.equal(db.category_balances.kas.balance, f.amount);
  assert.equal(db.category_balances.kas.income, f.amount);
  assert.equal(db.transactionsByMonth["2026-12"][f.novemberTx].status, "reversed");
  assert.equal(db.transactionsByMonth["2026-12"][f.decemberTx].status, undefined);
  assert.equal(db.financeSummaryByMonth["2026-12"].income, f.amount);
  assert.equal(db.financeSummaryByMonth["2026-12"].incomeItems[f.novemberTx], undefined);
  assert.equal(db.financeSummaryByMonth["2026-12"].incomeItems[f.decemberTx].amount, f.amount);

  const payment = db.paymentsByMonth["2026-12"][f.paymentId];
  assert.equal(payment.items[0].correction.cancelled, true);
  assert.equal(payment.items[1].correction, undefined);
  assert.equal(payment.cashReceived, f.amount);
  assert.equal(payment.appliedToBills, f.amount);
  assert.equal(db.payment_lookup[f.householdId]["2026-11"].kas[f.paymentId], undefined);
  assert.equal(db.payment_lookup[f.householdId]["2026-12"].kas[f.paymentId], "2026-12");

  const reversal = db.journal_entries["payment_reversal_" + f.paymentId + "_kas_202611"];
  assert.ok(reversal);
  assert.equal(reversal.totals.debit, f.amount);
  assert.equal(reversal.totals.credit, f.amount);
  assert.ok(db.journal_entries["payment_" + f.paymentId]);
  assert.equal(Object.values(db.audit_logs).length, 1);
});

test("correction rejects a payment with an ambiguous transaction source without writing", async () => {
  const f = fixture();
  f.database.transactionsByMonth["2026-12"].duplicate = structuredClone(f.database.transactionsByMonth["2026-12"][f.novemberTx]);
  const before = structuredClone(f.database);
  const correct = loadCorrection(f.database);
  await assert.rejects(
    correct({ householdId: f.householdId, category: "kas", billPeriod: "2026-11", reason: "Uji", recordedBy: "admin-test" }),
    /tidak ditemukan secara unik/
  );
  assert.deepEqual(f.database, before);
});
