const validPeriod = value => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

export function buildPublicFinanceProjection({ financeSummary = {}, paymentsByMonth = {}, expensesByMonth = {}, transactionsByMonth = {} }) {
  const periods = new Set([
    ...Object.keys(financeSummary || {}),
    ...Object.keys(paymentsByMonth || {}),
    ...Object.keys(expensesByMonth || {}),
    ...Object.keys(transactionsByMonth || {})
  ]);
  const labels = { kas: "Kas RT", air: "Air", sampah: "Sampah" };
  const result = {};
  const n = value => Math.max(0, Number(value) || 0);

  for (const period of periods) {
    if (!validPeriod(period)) continue;
    const saved = financeSummary?.[period] || {};
    const byCategory = {};
    for (const cat of ["kas", "air", "sampah"]) {
      byCategory[cat] = { income: 0, expenses: 0, incomeItems: [], expenseItems: [] };
    }

    const paymentRows = Object.entries(paymentsByMonth?.[period] || {});
    const expenseRows = Object.entries(expensesByMonth?.[period] || {});

    for (const [paymentId, payment] of paymentRows) {
      if (!payment || payment.cancelled || payment.status === "cancelled") continue;
      for (const [index, item] of (payment?.items || []).entries()) {
        const cat = item?.category || item?.cat;
        if (!byCategory[cat] || item?.advance || item?.correction?.cancelled) continue;
        const cash = n(item.cash);
        const recognized = cat === "air"
          ? (item.cashApplied === undefined ? Math.max(0, cash - n(item.surplus)) : n(item.cashApplied))
          : cash;
        if (!recognized) continue;
        const billPeriod = validPeriod(item.period) ? item.period : period;
        const billMonth = new Date(Number(billPeriod.slice(0, 4)), Number(billPeriod.slice(5, 7)) - 1, 1)
          .toLocaleDateString("id-ID", { month: "long", year: "numeric" });
        const row = {
          id: paymentId + "_" + index,
          date: payment.date || null,
          category: cat,
          amount: recognized,
          description: "Pembayaran warga · " + labels[cat] + " (tagihan " + billMonth + ")"
        };
        byCategory[cat].incomeItems.push(row);
        byCategory[cat].income += recognized;
      }
    }

    for (const [id, row] of Object.entries(saved.incomeItems || {})) {
      if (row?.cancelled || row?.reversed) continue;
      if (!/(penerapan pembayaran di muka|pelunasan tagihan air dari deposit)/i.test(String(row?.description || ""))) continue;
      const cat = row.category;
      if (!byCategory[cat] || byCategory[cat].incomeItems.some(x => x.id === id)) continue;
      const item = { id, date: row.date || null, category: cat, amount: n(row.amount), description: String(row.description).slice(0, 120) };
      if (item.amount) {
        byCategory[cat].incomeItems.push(item);
        byCategory[cat].income += item.amount;
      }
    }

    for (const [id, row] of expenseRows) {
      if (row?.cancelled || row?.reversed) continue;
      const cat = row?.category;
      const amount = n(row?.amount);
      if (!byCategory[cat] || !amount) continue;
      const item = { id, date: row.date || null, category: cat, amount, description: String(row.description || ("Pengeluaran " + labels[cat])).slice(0, 120) };
      byCategory[cat].expenseItems.push(item);
      byCategory[cat].expenses += amount;
    }

    const transactionRows = Object.entries(transactionsByMonth?.[period] || {});
    const knownPaymentRefs = new Set(paymentRows.flatMap(([id, row]) => [id, row?.id].filter(Boolean).map(String)));
    const unmatchedPayments = transactionRows.filter(([id, row]) => {
      const type = String(row?.type || "").toLowerCase();
      const desc = String(row?.description || "");
      return /^(payment|income|pemasukan)$/.test(type) &&
        row?.status !== "reversed" &&
        !(/deposit/i.test(desc)) &&
        !(row?.referenceId && knownPaymentRefs.has(String(row.referenceId)));
    });

    const airCashRefs = new Set(
      unmatchedPayments
        .filter(([, row]) => row?.category === "air" && /penerimaan kas air/i.test(String(row?.description || "")))
        .map(([id, row]) => String(row.referenceId || id))
    );
    const fallbackGroups = new Map();
    for (const [id, row] of unmatchedPayments) {
      const cat = row?.category;
      const amount = n(row?.amount);
      const desc = String(row?.description || "");
      if (!byCategory[cat] || !amount) continue;
      if (cat === "air" && airCashRefs.size && !/penerimaan kas air/i.test(desc) && airCashRefs.has(String(row.referenceId || id))) continue;
      const key = String(row.referenceId || id) + "|" + cat;
      if (!fallbackGroups.has(key)) {
        fallbackGroups.set(key, { id, date: row.date || null, category: cat, amount, description: desc.slice(0, 120) || ("Pembayaran warga · " + labels[cat]) });
      }
    }
    for (const item of fallbackGroups.values()) {
      byCategory[item.category].incomeItems.push(item);
      byCategory[item.category].income += item.amount;
    }

    const knownExpenseRefs = new Set(expenseRows.flatMap(([id, row]) => [id, row?.id].filter(Boolean).map(String)));
    for (const [id, row] of transactionRows) {
      const type = String(row?.type || "").toLowerCase();
      const cat = row?.category;
      const amount = n(row?.amount);
      if (!["expense", "pengeluaran"].includes(type) || row?.status === "reversed" || !byCategory[cat] || !amount ||
        (row?.referenceId && knownExpenseRefs.has(String(row.referenceId)))) continue;
      const item = { id, date: row.date || null, category: cat, amount, description: String(row.description || ("Pengeluaran " + labels[cat])).slice(0, 120) };
      byCategory[cat].expenseItems.push(item);
      byCategory[cat].expenses += amount;
    }

    for (const cat of ["kas", "air", "sampah"]) {
      byCategory[cat].incomeItems.sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
      byCategory[cat].expenseItems.sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
    }

    const income = Object.values(byCategory).flatMap(x => x.incomeItems);
    const expenses = Object.values(byCategory).flatMap(x => x.expenseItems);
    result[period] = {
      byCategory,
      income,
      expenses,
      totals: {
        income: income.reduce((sum, x) => sum + x.amount, 0),
        expenses: expenses.reduce((sum, x) => sum + x.amount, 0)
      }
    };
  }
  return result;
}