import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildInvoiceJournal,buildPaymentJournal,buildExpenseJournal,buildOpeningJournal,summarizeLedger,cashFlow,trialBalance,paymentRecognizedCash,buildWaiverJournal,calculateAvailableBalance,buildAdvanceApplicationJournal,buildPublicCashFlowSummary} from "../assets/js/accounting.js";
import {buildPublicFinanceProjection} from "../assets/js/public-projection.js";
const period="2026-11",date="2026-11-20";
test("invoice accrual records receivable and revenue, not cash",()=>{
 const j=buildInvoiceJournal({id:"inv1",period,date,householdId:"h1",category:"kas",amount:100000});
 assert.equal(j.totals.debit,100000);assert.equal(j.lines.some(x=>x.account==="asset.cash.kas"),false);
});
test("partial cash payment balances and increases cash only by received amount",()=>{
 const j=buildPaymentJournal({id:"p1",period,date,householdId:"h1",items:[{cat:"air",cash:40000,depositUsed:0,applied:40000,surplus:0}]});
 assert.equal(j.totals.debit,40000);assert.equal(j.totals.credit,40000);
 assert.equal(j.lines.find(x=>x.account==="asset.cash.air").billPeriod,period);
 assert.equal(j.lines.find(x=>x.account==="asset.receivable.air").billPeriod,period);
});
test("overpayment credits deposit liability, not revenue",()=>{
 const j=buildPaymentJournal({id:"p2",period,date,householdId:"h1",items:[{cat:"air",cash:70000,depositUsed:0,applied:50000,surplus:20000}]});
 assert.equal(j.lines.find(x=>x.account==="liability.deposit.air").credit,20000);
 assert.equal(j.lines.some(x=>x.account==="revenue.air"),false);
});
test("deposit application debits liability and credits receivable without cash movement",()=>{
 const j=buildPaymentJournal({id:"p3",period,date,householdId:"h1",items:[{cat:"air",cash:0,depositUsed:30000,applied:30000,surplus:0}]});
 assert.equal(j.lines.find(x=>x.account==="liability.deposit.air").debit,30000);
 assert.equal(j.lines.find(x=>x.account==="asset.receivable.air").credit,30000);
 assert.equal(j.lines.some(x=>x.account==="asset.cash.air"),false);
});
test("expense debits expense and credits cash",()=>{
 const j=buildExpenseJournal({id:"e1",period,date,category:"kas",amount:15000,description:"ATK"});
 assert.equal(j.lines[0].debit,15000);assert.equal(j.lines[1].credit,15000);
});
test("opening balances create balanced entry with separate deposits",()=>{
 const j=buildOpeningJournal({id:"o1",period,date,cash:{kas:500000},receivables:{kas:100000},deposits:{air:50000}});
 assert.equal(j.totals.debit,j.totals.credit);
 assert.equal(j.lines.find(x=>x.account==="liability.deposit.air").credit,50000);
});
test("ledger and cash flow exclude invoices and deposit applications from cash movement",()=>{
 const invoice=buildInvoiceJournal({id:"i",period,date,householdId:"h1",category:"air",amount:50000});
 const payment=buildPaymentJournal({id:"p",period,date,householdId:"h1",items:[{cat:"air",cash:60000,depositUsed:0,applied:50000,surplus:10000}]});
 const expense=buildExpenseJournal({id:"e",period,date,category:"air",amount:5000});
 const entries={i:invoice,p:payment,e:expense};
 const ledger=summarizeLedger(entries),flow=cashFlow(entries),tb=trialBalance(entries);
 assert.equal(ledger.balanced,true);assert.equal(tb.balanced,true);
 assert.equal(flow.inflow,60000);assert.equal(flow.outflow,5000);assert.equal(flow.net,55000);
});

test("future fixed prepayment is cash received but not recognized as income until invoice application",()=>{
 assert.equal(paymentRecognizedCash({cash:100000,applied:100000,advance:true}),0);
 assert.equal(paymentRecognizedCash({cash:100000,applied:100000}),100000);
});
test("air overpayment recognizes only cash applied to receivables, not deposit surplus",()=>{

 assert.equal(paymentRecognizedCash({cash:70000,applied:70000,cashApplied:50000}),50000);
});

test("waiver writes off receivable without cash movement and stays balanced",()=>{
 const j=buildWaiverJournal({id:"w1",period,date,householdId:"h1",category:"kas",amount:30000,reason:"Rumah kosong"});
 assert.equal(j.sourceType,"receivable_waiver");
 assert.equal(j.totals.debit,30000);
 assert.equal(j.totals.credit,30000);
 assert.equal(j.lines.find(x=>x.account==="asset.receivable.kas").credit,30000);
 assert.equal(j.lines.some(x=>x.account.startsWith("asset.cash.")),false);
 const flow=cashFlow({w1:j});
 assert.equal(flow.inflow,0);assert.equal(flow.outflow,0);assert.equal(flow.net,0);
});
test("opening cash and deposit journal balances without counting as period cash flow",()=>{
 const opening=buildOpeningJournal({id:"opening_balance_2026-11",period:"2026-11",date:"2026-11-01",cash:{kas:10000000,air:2000000},receivables:{},deposits:{air:250000},createdAt:1});
 assert.equal(opening.sourceType,"opening_balance");
 assert.equal(opening.totals.debit,12000000);
 assert.equal(opening.totals.credit,12000000);
 assert.equal(opening.lines.find(x=>x.account==="asset.cash.kas").debit,10000000);
 assert.equal(opening.lines.find(x=>x.account==="liability.deposit.air").credit,250000);
 const flow=cashFlow({opening});
 assert.equal(flow.inflow,0);assert.equal(flow.outflow,0);assert.equal(flow.net,0);
});

test("spendable cash deducts deposit and unearned advance liabilities",()=>{
 assert.equal(calculateAvailableBalance({cashBalance:1000000,depositLiability:150000,advanceLiability:200000}),650000);
 assert.equal(calculateAvailableBalance({cashBalance:100000,depositLiability:150000,advanceLiability:0}),-50000);
});
test("deposit is restricted to water and advance is restricted to fixed dues",()=>{
 assert.throws(()=>buildPaymentJournal({id:"bad-deposit",period,date,householdId:"h1",items:[{cat:"kas",cash:0,depositUsed:1000,applied:1000,surplus:0}]}),/Deposit hanya diperbolehkan/);
 assert.throws(()=>buildPaymentJournal({id:"bad-air-advance",period,date,householdId:"h1",items:[{cat:"air",cash:1000,applied:1000,advance:true}]}),/Pembayaran di muka hanya berlaku/);
 assert.throws(()=>buildAdvanceApplicationJournal({id:"bad-advance",period,date,householdId:"h1",category:"air",amount:1000}),/Uang muka hanya berlaku/);
});

test("public cash flow uses actual transaction records and excludes deposit-only applications",()=>{
 const projection=buildPublicCashFlowSummary({
  "2026-11":{
   kas:{type:"payment",category:"kas",amount:100000,date:"2026-11-01",description:"Pelunasan Kas RT"},
   air:{type:"payment",category:"air",amount:75000,date:"2026-11-02",description:"Penerimaan kas Air"},
   sampah:{type:"payment",category:"sampah",amount:50000,date:"2026-11-03",description:"Pelunasan Sampah"},
   deposit:{type:"payment",category:"air",amount:25000,date:"2026-11-04",description:"Pelunasan otomatis dari deposit air"},
   expense:{type:"expense",category:"sampah",amount:30000,date:"2026-11-05",description:"Pembelian alat kebersihan"}
  }
 });
 assert.equal(projection["2026-11"].income,225000);
 assert.equal(projection["2026-11"].expenses,30000);
 assert.equal(Object.keys(projection["2026-11"].incomeItems).length,3);
 assert.equal(Object.keys(projection["2026-11"].expenseItems).length,1);
});


test("public projection includes Air deposit application as recognized income",()=>{
 const projection=buildPublicFinanceProjection({
  financeSummary:{"2026-11":{income:30000,incomeItems:{deposit_auto_p1:{date:"2026-11-01",category:"air",amount:30000,description:"Pelunasan tagihan Air dari deposit"}}}},
  paymentsByMonth:{"2026-11":{p1:{householdId:"h1",items:[{cat:"air",cash:0,depositUsed:30000,applied:30000,surplus:0}],date:"2026-11-01"}}},
  transactionsByMonth:{"2026-11":{t1:{type:"payment",category:"air",amount:30000,referenceId:"p1",description:"Pelunasan otomatis dari deposit air"}}}
 });
 assert.equal(projection["2026-11"].totals.income,30000);
 assert.equal(projection["2026-11"].byCategory.air.incomeItems.length,1);
});

test("public projection excludes corrected payment allocations and reversed fallback rows",()=>{
 const projection=buildPublicFinanceProjection({
  paymentsByMonth:{"2026-11":{p1:{date:"2026-11-01",items:[{cat:"kas",cash:50000,applied:50000,period:"2026-11",correction:{cancelled:true}}]}}},
  transactionsByMonth:{"2026-11":{t1:{type:"payment",category:"kas",amount:50000,status:"reversed",referenceId:"legacy",description:"Pembayaran Kas RT"}}}
 });
 assert.equal(projection["2026-11"].totals.income,0);
});


test("application backup includes the payment lookup index",()=>{
 const source=readFileSync(new URL("../assets/js/data.js",import.meta.url),"utf8");
 assert.ok(source.split(/\r?\n/).some(line=>/const\s+nodes\s*=/.test(line)&&line.includes('"payment_lookup"')));
});

test("payment correction removes the cancelled month from its lookup index atomically",()=>{
 const source=readFileSync(new URL("../assets/js/payment-corrections.js",import.meta.url),"utf8");
 assert.match(source,/updates\["payment_lookup\/"\s*\+\s*householdId\s*\+\s*".*?billPeriod.*?paymentId\]\s*=\s*null/);
});
