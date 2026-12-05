import { ref, get, onValue, push, set, update, runTransaction } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-database.js";
import { db } from "./firebase.js";
import { buildExpenseJournal, buildInvoiceJournal, buildPaymentJournal, buildOpeningJournal, buildInvoiceAdjustmentJournal, buildAdvanceApplicationJournal, buildWaiverJournal, calculateAvailableBalance, buildPublicCashFlowSummary } from "./accounting.js?v=20261126-cashflowfix2";

const root = (path) => ref(db, path);
async function retryIdempotent(operation) {
  try { return await operation(); }
  catch(firstError) { try { return await operation(); } catch(secondError) { secondError.cause=firstError; throw secondError; } }
}
export async function assertDatabaseOnline() {
  if (!db) throw new Error("Firebase belum dikonfigurasi.");
  // Do not call get() on the reserved .info/connected path. Read requests
  // below use Firebase get() directly; writes require server acknowledgement.
  return true;
}
export async function writeAndVerify(updates, verifyPaths=[]) {
  await assertDatabaseOnline();
  await update(ref(db), updates); // resolves only after Firebase acknowledges the write
  for (const path of verifyPaths) {
    const snap = await get(root(path));
    if (!snap.exists()) throw new Error("Server belum mengonfirmasi data tersimpan pada " + path + ". Periksa database sebelum mengulangi transaksi.");
  }
  return true;
}

export async function read(path) {
  if (!db) throw new Error("Firebase belum dikonfigurasi.");
  const snap = await get(root(path));
  return snap.exists() ? snap.val() : null;
}
export function watch(path, callback, onError=console.error) {
  if (!db) return () => {};
  let cancelled=false, starting=false, stopConnection=null, stopValue=null;
  const start=async()=>{
    if(cancelled||starting||stopValue) return;
    starting=true;
    try {
      await assertDatabaseOnline();
      const initial=await get(root(path));
      if(cancelled) return;
      callback(initial.exists()?initial.val():null);
      stopValue=onValue(root(path), snap=>{
        if(!cancelled) callback(snap.exists()?snap.val():null);
      },onError);
    } catch(error) {
      if(!cancelled) onError(error);
    } finally {
      starting=false;
    }
  };
  stopConnection=onValue(root(".info/connected"),snap=>{
    if(snap.val()===true) start();
  },onError);
  return ()=>{
    cancelled=true;
    if(stopConnection) stopConnection();
    if(stopValue) stopValue();
  };
}
export function isHouseholdBillingEnabled(house, category) { return house?.billingEnabled?.[category] !== false; }
export async function saveHousehold(data) {
  if (!db) throw new Error("Firebase belum dikonfigurasi.");
  const id = data.id || push(root("households")).key;
  await set(root(`households/${id}`), {...data, id, updatedAt:Date.now()});
  return id;
}
export async function applyMonthlySummaryDelta(period, entryId, delta) {
  if(!validPeriod(period)) throw new Error("Periode ringkasan tidak valid.");
  const summaryRef=root(`financeSummaryByMonth/${period}`);
  const result=await runTransaction(summaryRef,current=>{
    const s=current||{income:0,expenses:0,byCategory:{},incomeItems:{},expenseItems:{},applied:{}};
    s.applied=s.applied||{};
    if(s.applied[entryId]) return s;
    const amount=Math.max(0,Number(delta.amount)||0);
    const category=["kas","air","sampah"].includes(delta.category)?delta.category:"lainnya";
    s.byCategory=s.byCategory||{};
    s.byCategory[category]=s.byCategory[category]||{income:0,expenses:0};
    if(delta.type==="income"){
      s.income=(Number(s.income)||0)+amount;
      s.byCategory[category].income+=amount;
      s.incomeItems=s.incomeItems||{};
      s.incomeItems[entryId]={date:delta.date||null,category,amount,description:String(delta.description||"Pemasukan").slice(0,120)};
    }else if(delta.type==="expense"){
      s.expenses=(Number(s.expenses)||0)+amount;
      s.byCategory[category].expenses+=amount;
      s.expenseItems=s.expenseItems||{};
      s.expenseItems[entryId]={date:delta.date||null,category,amount,description:String(delta.description||"Pengeluaran").slice(0,120)};
    }
    s.applied[entryId]=true;
    s.updatedAt=Date.now();
    return s;
  },{applyLocally:false});
  if(!result.committed) throw new Error("Ringkasan bulanan tidak berhasil diperbarui.");
  return result.snapshot.val();
}
export async function setHouseholdArrearPeriod(householdId, period, category, amount, details={}) {
  if(!validPeriod(period)||!["kas","air","sampah"].includes(category)) throw new Error("Periode atau kategori tunggakan tidak valid.");
  const value=Math.max(0,Number(amount)||0);
  const ledgerRef=root(`arrearsLedger/${householdId}`);
  const result=await runTransaction(ledgerRef,current=>{
    const ledger=current||{};
    ledger[period]=ledger[period]||{};
    ledger[period][category]=value;
    if(category==="air"&&Number.isFinite(Number(details.airUsageM3)))ledger[period].airUsageM3=Math.max(0,Number(details.airUsageM3));
    if(category==="air"&&details.sanctionApplied){ledger[period].sanctionApplied=true;ledger[period].sanctionReason=String(details.sanctionReason||"Sanksi Air").slice(0,180);ledger[period].sanctionAmount=Math.max(0,Number(details.sanctionAmount)||0);}
    ledger[period].updatedAt=Date.now();
    return ledger;
  },{applyLocally:false});
  if(!result.committed) throw new Error("Gagal memperbarui rincian tunggakan.");
  const ledger=result.snapshot.val()||{};
  const totals={kas:0,air:0,sampah:0,total:0,periodCount:0};
  for(const [month,row] of Object.entries(ledger)){
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) continue;
    let hasDue=false;
    for(const cat of ["kas","air","sampah"]){const n=Math.max(0,Number(row?.[cat])||0);totals[cat]+=n;if(n>0)hasDue=true;}
    if(hasDue)totals.periodCount++;
  }
  totals.total=totals.kas+totals.air+totals.sampah;
  totals.updatedAt=Date.now();
  await set(root(`arrearsSummary/${householdId}`),totals);
  return totals;
}
export async function waiveHouseholdBill({householdId,period,category,reason,recordedBy}) {
  if(!db) throw new Error("Firebase belum dikonfigurasi.");
  if(!householdId||!validPeriod(period)||!["kas","air","sampah"].includes(category)) throw new Error("Rumah, periode, atau kategori pemutihan tidak valid.");
  if(period>currentPeriodKey()) throw new Error("Pemutihan hanya dapat dilakukan untuk periode berjalan atau sebelumnya.");
  const cleanReason=String(reason||"").trim().slice(0,180);
  if(!cleanReason) throw new Error("Alasan pemutihan wajib diisi.");
  const billPath="bills/"+period+"/"+householdId+"/"+category;
  const ledgerPath="arrearsLedger/"+householdId+"/"+period;
  const [bill,ledger,house]=await Promise.all([read(billPath),read(ledgerPath),read("households/"+householdId)]);
  if(!house) throw new Error("Data rumah tidak ditemukan.");
  if(ledger?.waivers?.[category]||bill?.waived) throw new Error("Periode ini sudah diputihkan.");
  const due=Math.max(0,Number(ledger?.[category]??bill?.remaining??((Number(bill?.amount)||0)-(Number(bill?.paidAmount)||0)))||0);
  if(due<=0) throw new Error("Tidak ada sisa tagihan untuk diputihkan.");
  const now=Date.now(),waiverId="waiver_"+householdId+"_"+period+"_"+category;
  const journal=buildWaiverJournal({id:waiverId,period,date:period+"-01",householdId,category,amount:due,reason:cleanReason,recordedBy,createdAt:now});
  const updatedBill={...(bill||{}),amount:Number(bill?.amount)||due,paidAmount:Number(bill?.paidAmount)||0,remaining:0,status:"waived",waived:true,waivedAmount:due,waiverId,waivedAt:now,waivedBy:recordedBy||null,waiverReason:cleanReason};
  const updates={
    [billPath]:updatedBill,
    [ledgerPath+"/"+category]:0,
    [ledgerPath+"/waivers/"+category]:{id:waiverId,amount:due,reason:cleanReason,recordedBy:recordedBy||null,createdAt:now},
    ["audit_logs/"+push(root("audit_logs")).key]:{type:"household_bill_waived",householdId,period,category,amount:due,reason:cleanReason,recordedBy:recordedBy||null,createdAt:now}
  };
  if(journal) updates["journal_entries/"+journal.id]=journal;
  await writeAndVerify(updates,[billPath,ledgerPath+"/"+category]);
  const fresh=await getHouseholdArrearLedger(householdId);
  const totals={kas:0,air:0,sampah:0,total:0,periodCount:0,updatedAt:Date.now()};
  for(const [month,row] of Object.entries(fresh||{})){
    if(!validPeriod(month)) continue;
    let hasDue=false;
    for(const cat of ["kas","air","sampah"]){const value=Math.max(0,Number(row?.[cat])||0);totals[cat]+=value;if(value>0)hasDue=true;}
    if(hasDue)totals.periodCount++;
  }
  totals.total=totals.kas+totals.air+totals.sampah;
  await set(root("arrearsSummary/"+householdId),totals);
  await refreshPublicSnapshotSafely();
  return {householdId,period,category,amount:due,waiverId};
}

export async function getHouseholdArrearLedger(householdId) {
  return await read(`arrearsLedger/${householdId}`) || {};
}
export async function getHouseholds() {
  return await read("households") || {};
}
export async function getMonthBills(monthKey) {
  return await read(`bills/${monthKey}`) || {};
}
export async function getPayments(period=null) {
  return period ? await read(`paymentsByMonth/${period}`) || {} : await read("paymentsByMonth") || {};
}
export async function getExpenses(period=null) {
  return period ? await read(`expensesByMonth/${period}`) || {} : await read("expensesByMonth") || {};
}
export async function getMonthTransactions(period) {
  if(!validPeriod(period)) throw new Error("Periode transaksi tidak valid.");
  return await read(`transactionsByMonth/${period}`) || {};
}
const validPeriod = value => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const nextMonth = value => { const [y,m]=value.split("-").map(Number); const d=new Date(y,m,1); return String(d.getFullYear())+"-"+String(d.getMonth()+1).padStart(2,"0"); };
const previousMonth = value => { const [y,m]=value.split("-").map(Number); const d=new Date(y,m-2,1); return String(d.getFullYear())+"-"+String(d.getMonth()+1).padStart(2,"0"); };
const currentPeriodKey = () => { const now=new Date(); return `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}`; };
async function applyDepositToWaterBill(period,householdId,recordedBy){
  const [bill,deposit]=await Promise.all([
    read(`bills/${period}/${householdId}/air`),
    read(`deposits/${householdId}/air`)
  ]);
  if(!bill)return 0;
  const due=Math.max(0,Number(bill.amount??bill.totalAmount??bill.remaining)||0);
  const paid=Math.max(0,Number(bill.paidAmount)||0);
  const available=Math.max(0,Number(deposit)||0);
  const use=Math.min(available,Math.max(0,due-paid));
  if(use<=0)return 0;
  const now=Date.now(),depositAfter=available-use,remaining=Math.max(0,due-paid-use);
  const paymentRef=push(root(`paymentsByMonth/${period}`));
  const txRef=push(root(`transactionsByMonth/${period}`));
  const ledgerRef=push(root("deposit_ledger"));
  const journal=buildPaymentJournal({id:"payment_"+paymentRef.key,period,date:period+"-01",householdId,items:[{cat:"air",cash:0,depositUsed:use,applied:use,surplus:0}],createdAt:now});
  const updates={
    [`deposits/${householdId}/air`]:depositAfter,
    [`bills/${period}/${householdId}/air/paidAmount`]:paid+use,
    [`bills/${period}/${householdId}/air/remaining`]:remaining,
    [`bills/${period}/${householdId}/air/depositAppliedAmount`]:Number(bill.depositAppliedAmount||0)+use,
    [`bills/${period}/${householdId}/air/status`]:remaining===0?"paid":"partial",
    [`arrearsLedger/${householdId}/${period}/air`]:remaining,
    [`deposit_ledger/${ledgerRef.key}`]:{householdId,category:"air",amount:-use,before:available,after:depositAfter,type:"deposit_auto_applied",date:period+"-01",period,paymentId:paymentRef.key,createdAt:now,recordedBy:recordedBy||null},
    [`paymentsByMonth/${period}/${paymentRef.key}`]:{id:paymentRef.key,type:"automatic_deposit_application",householdId,period,date:period+"-01",items:[{cat:"air",cash:0,depositUsed:use,applied:use,surplus:0,remaining}],cashReceived:0,depositUsed:use,appliedToBills:use,surplusDeposit:0,method:"deposit_auto",note:"Pelunasan otomatis dari deposit air",recordedBy:recordedBy||null,createdAt:now},
    [`journal_entries/${journal.id}`]:journal,
    [`transactionsByMonth/${period}/${txRef.key}`]:{id:txRef.key,type:"payment",category:"air",amount:use,householdId,referenceId:paymentRef.key,date:period+"-01",description:"Pelunasan otomatis dari deposit air",recordedBy:recordedBy||null,createdAt:now},
  };
  await writeAndVerify(updates,[`paymentsByMonth/${period}/${paymentRef.key}`,`bills/${period}/${householdId}/air`,`deposits/${householdId}/air`]);
  await retryIdempotent(()=>setHouseholdArrearPeriod(householdId,period,"air",remaining,{airUsageM3:Math.max(0,Number(bill.usage)||0),sanctionApplied:!!bill.sanctionApplied,sanctionReason:bill.sanctionReason,sanctionAmount:bill.sanctionAmount}));
  await retryIdempotent(()=>applyMonthlySummaryDelta(period,"deposit_auto_"+paymentRef.key,{type:"income",category:"air",amount:use,date:period+"-01",description:"Pelunasan tagihan Air dari deposit"}));
  return use;
}

export async function syncHouseholdBillingHistory(householdId) {
  if(!db) throw new Error("Firebase belum dikonfigurasi.");
  const [house,settings,ledger]=await Promise.all([
    read("households/"+householdId),getBillingSettings(),getHouseholdArrearLedger(householdId)
  ]);
  if(!house) throw new Error("Data rumah tidak ditemukan.");
  const start=validPeriod(house.billingStartPeriod)?house.billingStartPeriod:
    validPeriod(house.openingArrearsPeriod)?house.openingArrearsPeriod:null;
  const goLive=validPeriod(settings.goLivePeriod)?settings.goLivePeriod:null;
  if(!start||!goLive||start>=goLive||house.status==="empty"||house.status==="inactive") return {created:0,from:start,to:goLive};
  const rates={kas:Math.max(0,Number(settings.kasMonthly)||0),sampah:Math.max(0,Number(settings.sampahMonthly)||0)};
  const updates={},now=Date.now();
  let created=0;
  for(const cat of ["kas","sampah"]){
    if(!isHouseholdBillingEnabled(house,cat)||rates[cat]<=0) continue;
    for(let period=start;period<goLive;period=nextMonth(period)){
      const existingLedger=ledger?.[period]?.[cat];
      const existingBill=await read("bills/"+period+"/"+householdId+"/"+cat);
      if(existingLedger!==undefined&&existingLedger!==null) continue;
      if(existingBill){
        const remaining=Math.max(0,Number(existingBill.remaining??(Number(existingBill.amount||0)-Number(existingBill.paidAmount||0)))||0);
        updates["arrearsLedger/"+householdId+"/"+period+"/"+cat]=remaining;
        created++;
        continue;
      }
      updates["bills/"+period+"/"+householdId+"/"+cat]={amount:rates[cat],paidAmount:0,remaining:rates[cat],status:"unpaid",openingArrears:true,createdAt:now,source:"household_start_period_sync"};
      updates["arrearsLedger/"+householdId+"/"+period+"/"+cat]=rates[cat];
      const journal=buildOpeningJournal({id:"opening_arrears_"+householdId+"_"+period+"_"+cat,period:goLive,date:goLive+"-01",cash:{},receivables:{[cat]:rates[cat]},deposits:{},createdAt:now});
      if(journal) updates["journal_entries/"+journal.id]=journal;
      created++;
    }
  }
  if(created){
    await writeAndVerify(updates,["arrearsLedger/"+householdId]);
    const fresh=await getHouseholdArrearLedger(householdId);
    const totals={kas:0,air:0,sampah:0,total:0,periodCount:0,updatedAt:Date.now()};
    for(const [period,row] of Object.entries(fresh||{})){
      if(!validPeriod(period)) continue;
      let hasDue=false;
      for(const cat of ["kas","air","sampah"]){const n=Math.max(0,Number(row?.[cat])||0);totals[cat]+=n;if(n>0)hasDue=true;}
      if(hasDue)totals.periodCount++;
    }
    totals.total=totals.kas+totals.air+totals.sampah;
    await set(root("arrearsSummary/"+householdId),totals);
    await refreshPublicSnapshotSafely();
  }
  return {created,from:start,to:goLive};
}

export async function createMonthlyBills(period, recordedBy) {
  if (!db) throw new Error("Firebase belum dikonfigurasi.");
  if (!validPeriod(period)) throw new Error("Periode tagihan tidak valid.");
  const lockRef=root(`billing_runs/${period}`);
  const claim=await runTransaction(lockRef,current=>{
    if(current && current.status!=="failed") return;
    return {status:"processing",startedAt:Date.now(),recordedBy:recordedBy||null};
  },{applyLocally:false});
  if(!claim.committed) {
    const state=claim.snapshot.val();
    if(state?.status==="completed") throw new Error(`Tagihan periode ${period} sudah pernah dibuat. Tidak dapat dibuat dua kali.`);
    throw new Error("Pembuatan tagihan periode ini sedang diproses atau perlu pemeriksaan pengurus.");
  }
  let primaryCommitted=false;
  try {
    const [homes,settings,existing,deposits,balances,advancePayments,allArrears,allWaterReadings,allBills]=await Promise.all([
      getHouseholds(),getBillingSettings(),getMonthBills(period),read("deposits"),read("category_balances"),read("fixed_advance_payments"),read("arrearsLedger"),read("water_readings"),read("bills")
    ]);
    const goLivePeriod=validPeriod(settings.goLivePeriod)?settings.goLivePeriod:period;
    if(period<goLivePeriod) throw new Error("Periode tagihan tidak boleh sebelum titik awal pembukuan "+goLivePeriod+".");
    const active=Object.entries(homes).filter(([,h])=>h && h.status!=="empty" && h.status!=="inactive");
    if(!active.length) throw new Error("Tidak ada rumah aktif/kontrak yang dapat dibuatkan tagihan.");
    const billableHouseholdCount=active.filter(([,h])=>["kas","air","sampah"].some(cat=>isHouseholdBillingEnabled(h,cat))).length;
    if(!billableHouseholdCount) throw new Error("Semua kategori kewajiban rumah sedang OFF. Tidak ada tagihan yang dibuat.");
    if(Object.keys(existing).length) throw new Error("Data tagihan periode ini sudah ada. Proses dihentikan agar tidak menimpa tagihan.");
    const updates={},summaryDeltas=[];
    const now=Date.now();
    for(const [id,h] of active){
      const raw={kas:Number(settings.kasMonthly)||0,sampah:Number(settings.sampahMonthly)||0,air:Number(settings.waterAdmin)||0};
      const arrearsStart=h.arrearsStartPeriod||{};
      const legacyStart=h.openingArrearsPeriod||goLivePeriod;
      const startFor=(cat)=>validPeriod(arrearsStart[cat])?arrearsStart[cat]:(validPeriod(h.billingStartPeriod)?h.billingStartPeriod:(h.openingArrearsRecorded&&validPeriod(legacyStart)?legacyStart:null));
      for(const cat of ["kas","sampah"]){
        if(!isHouseholdBillingEnabled(h,cat))continue;
        const start=startFor(cat);
        if(!start||start>=goLivePeriod)continue;
        const rate=raw[cat];
        if(rate<=0)continue;
        for(let cursor=start;cursor<goLivePeriod&&cursor<period;cursor=nextMonth(cursor)){
          const already=allArrears?.[id]?.[cursor]?.[cat];
          if(already!==undefined&&already!==null)continue;
          updates["bills/"+cursor+"/"+id+"/"+cat]={amount:rate,paidAmount:0,remaining:rate,status:"unpaid",openingArrears:true,createdAt:now};
          updates["arrearsLedger/"+id+"/"+cursor+"/"+cat]=rate;
          const openingJournal=buildOpeningJournal({id:"opening_arrears_"+id+"_"+cursor+"_"+cat,period:goLivePeriod,date:goLivePeriod+"-01",cash:{},receivables:{[cat]:rate},deposits:{},createdAt:now});
          if(openingJournal)updates["journal_entries/"+openingJournal.id]=openingJournal;
        }
      }
      const airOpening=Math.max(0,Number(h.openingArrears?.air)||0);
      const applyAirOpening=isHouseholdBillingEnabled(h,"air")&&airOpening>0&&!h.openingAirArrearsRecorded&&goLivePeriod<=period&&(allArrears?.[id]?.[goLivePeriod]?.air===undefined||allArrears?.[id]?.[goLivePeriod]?.air===null);
      const fixedAdvance=advancePayments?.[id]?.[period]||{};
      const kasBillAmount=isHouseholdBillingEnabled(h,"kas")?(fixedAdvance.kas?Math.max(0,Number(fixedAdvance.kas.rate)||Number(fixedAdvance.kas.amount)||raw.kas):raw.kas):0;
      const sampahBillAmount=isHouseholdBillingEnabled(h,"sampah")?(fixedAdvance.sampah?Math.max(0,Number(fixedAdvance.sampah.rate)||Number(fixedAdvance.sampah.amount)||raw.sampah):raw.sampah):0;
      const kasAdvance=fixedAdvance.kas?Math.min(kasBillAmount,Math.max(0,Number(fixedAdvance.kas.amount)||0)):0;
      const sampahAdvance=fixedAdvance.sampah?Math.min(sampahBillAmount,Math.max(0,Number(fixedAdvance.sampah.amount)||0)):0;
      const row={
        ...(isHouseholdBillingEnabled(h,"kas")?{kas:{amount:kasBillAmount,paidAmount:kasAdvance,remaining:Math.max(0,kasBillAmount-kasAdvance),status:kasBillAmount===0||kasAdvance>=kasBillAmount?"paid":kasAdvance>0?"partial":"unpaid",...(kasAdvance?{advancePaymentId:fixedAdvance.kas.paymentId,advancePaidAt:fixedAdvance.kas.paidAt,rateLocked:kasBillAmount}:{}),createdAt:now}}:{}),
        ...(isHouseholdBillingEnabled(h,"sampah")?{sampah:{amount:sampahBillAmount,paidAmount:sampahAdvance,remaining:Math.max(0,sampahBillAmount-sampahAdvance),status:sampahBillAmount===0||sampahAdvance>=sampahBillAmount?"paid":sampahAdvance>0?"partial":"unpaid",...(sampahAdvance?{advancePaymentId:fixedAdvance.sampah.paymentId,advancePaidAt:fixedAdvance.sampah.paidAt,rateLocked:sampahBillAmount}:{}),createdAt:now}}:{}),
        ...(isHouseholdBillingEnabled(h,"air")?{air:(()=>{
          const policy=settings.waterSanction||{},unpaidLimit=policy.enabled?Math.max(1,Number(policy.unpaidMonths)||3):0,meterLimit=policy.enabled?Math.max(1,Number(policy.missingMeterMonths)||2):0;
          const sanctionStart=validPeriod(h.billingStartPeriod)&&h.billingStartPeriod>goLivePeriod?h.billingStartPeriod:goLivePeriod;
          let unpaidStreak=0,missingStreak=0,unpaidBroken=false,meterBroken=false,cursor=period;
          while(cursor>sanctionStart&&((!unpaidBroken&&unpaidStreak<unpaidLimit)||(!meterBroken&&missingStreak<meterLimit))){
            cursor=previousMonth(cursor);
            if(!unpaidBroken&&unpaidStreak<unpaidLimit){const due=Number(allArrears?.[id]?.[cursor]?.air??allBills?.[cursor]?.[id]?.air?.remaining??0);if(due>0)unpaidStreak++;else unpaidBroken=true;}
            if(!meterBroken&&missingStreak<meterLimit){if(!allWaterReadings?.[cursor]?.[id])missingStreak++;else meterBroken=true;}
          }
          const reasons=[];
          if(unpaidLimit&&!unpaidBroken&&unpaidStreak>=unpaidLimit)reasons.push("Tunggakan air "+unpaidStreak+" bulan berturut-turut");
          if(meterLimit&&!meterBroken&&missingStreak>=meterLimit)reasons.push("Tidak mengirim meter "+missingStreak+" bulan berturut-turut");
          const sanctioned=!!policy.enabled&&reasons.length>0,mode=policy.mode==="fixed_amount"?"fixed_amount":"highest_usage";
          const historicalUsages=Object.entries(allWaterReadings||{}).filter(([p])=>validPeriod(p)&&p<period).map(([,rows])=>Number(rows?.[id]?.usage)||0);
          const highestUsage=sanctioned&&mode==="highest_usage"?Math.max(0,...historicalUsages):0;
          const sanctionAmount=sanctioned&&mode==="fixed_amount"?Math.max(0,Number(policy.fixedAmount)||0):0;
          const sanctionUsageAmount=sanctioned&&mode==="highest_usage"?Math.round(highestUsage*(Number(settings.waterPerM3)||0)):0;
          const amount=raw.air+sanctionAmount+sanctionUsageAmount;
          return {amount,adminAmount:raw.air,usage:0,usageAmount:sanctionUsageAmount,billedUsage:highestUsage,sanctionApplied:sanctioned,sanctionMode:sanctioned?mode:null,sanctionAmount:sanctionAmount+sanctionUsageAmount,sanctionUsage:highestUsage,sanctionReason:reasons.join("; "),unpaidStreak,missingMeterStreak:missingStreak,previousMeter:Number(h.currentWaterMeter??h.initialWaterMeter)||0,currentMeter:Number(h.currentWaterMeter??h.initialWaterMeter)||0,paidAmount:0,remaining:amount,status:amount>0?"unpaid":"paid",createdAt:now};
        })()}:{})
      };
      if(applyAirOpening){row.air.amount+=airOpening;row.air.remaining+=airOpening;row.air.openingArrears=airOpening;row.air.status="unpaid";updates["households/"+id+"/openingAirArrearsRecorded"]=true;}
      if(applyAirOpening){
        const openingJournal=buildOpeningJournal({id:"opening_arrears_"+id+"_"+goLivePeriod+"_air",period:goLivePeriod,date:goLivePeriod+"-01",cash:{},receivables:{air:airOpening},deposits:{},createdAt:now});
        if(openingJournal)updates["journal_entries/"+openingJournal.id]=openingJournal;
      }
      const applied={};
      for(const cat of ["air"]){
        if(!row[cat])continue;
        const available=Math.max(0,Number(deposits?.[id]?.[cat])||0);
        const used=Math.min(available,Math.max(0,Number(row[cat].remaining)||0));
        if(used>0){
          applied[cat]=used;
          summaryDeltas.push({id:"deposit_auto_"+period+"_"+id+"_air",category:"air",amount:used,description:"Pelunasan tagihan Air dari deposit"});
          row[cat].paidAmount=Number(row[cat].paidAmount||0)+used;row[cat].remaining=Math.max(0,Number(row[cat].remaining||0)-used);row[cat].depositAppliedAmount=Number(row[cat].depositAppliedAmount||0)+used;
          row[cat].status=row[cat].remaining===0?"paid":"partial";
          updates[`deposits/${id}/${cat}`]=available-used;
          const ledgerRef=push(root("deposit_ledger"));
          updates[`deposit_ledger/${ledgerRef.key}`]={householdId:id,category:cat,amount:-used,before:available,after:available-used,type:"deposit_auto_applied",date:period+"-01",period,createdAt:now,recordedBy:recordedBy||null};
        }
      }
      if(Object.keys(row).length)updates[`bills/${period}/${id}`]=row;
      updates[`arrearsLedger/${id}/${period}`]={...(allArrears?.[id]?.[period]||{}),...(row.kas?{kas:row.kas.remaining}:{}),...(row.sampah?{sampah:row.sampah.remaining}:{}),...(row.air?{air:row.air.remaining}:{}),updatedAt:now};
      for(const cat of ["kas","sampah","air"]){
        if(!row[cat])continue;
        const invoice=buildInvoiceJournal({id:"invoice_"+period+"_"+id+"_"+cat,period,date:period+"-01",householdId:id,category:cat,amount:cat==="air"?Math.max(0,row.air.amount-Number(row.air.openingArrears||0)):row[cat].amount,createdAt:now});
        if(invoice)updates[`journal_entries/${invoice.id}`]=invoice;
        const advanceAmount=cat==="kas"?kasAdvance:cat==="sampah"?sampahAdvance:0;
        if(advanceAmount>0){
          const advanceJournal=buildAdvanceApplicationJournal({id:"advance_apply_"+period+"_"+id+"_"+cat,period,date:period+"-01",householdId:id,category:cat,amount:advanceAmount,createdAt:now});
          if(advanceJournal)updates["journal_entries/"+advanceJournal.id]=advanceJournal;
          summaryDeltas.push({id:"advance_apply_"+period+"_"+id+"_"+cat,category:cat,amount:advanceAmount,description:"Penerapan pembayaran di muka "+cat});
        }
      }
      if(Object.keys(applied).length){
        const paymentRef=push(root(`paymentsByMonth/${period}`));
        const items=Object.entries(applied).map(([cat,amount])=>({cat,cash:0,depositUsed:amount,applied:amount,surplus:0,remaining:row[cat].remaining}));
        updates[`paymentsByMonth/${period}/${paymentRef.key}`]={id:paymentRef.key,type:"automatic_deposit_application",householdId:id,householdLabel:h.block||"",period,date:period+"-01",items,cashReceived:0,depositUsed:Object.values(applied).reduce((a,b)=>a+b,0),appliedToBills:Object.values(applied).reduce((a,b)=>a+b,0),surplusDeposit:0,method:"deposit_auto",note:"Pemotongan deposit otomatis saat tagihan dibuat",recordedBy:recordedBy||null,createdAt:now};
        const depositJournal=buildPaymentJournal({id:"payment_"+paymentRef.key,period,date:period+"-01",householdId:id,items,createdAt:now});
        if(depositJournal)updates[`journal_entries/${depositJournal.id}`]=depositJournal;
      }
    }
    updates[`billing_runs/${period}/status`]="processing";
    updates[`billing_runs/${period}/householdCount`]=billableHouseholdCount;
    updates[`billing_runs/${period}/rates`]={kasMonthly:Number(settings.kasMonthly)||0,sampahMonthly:Number(settings.sampahMonthly)||0,waterAdmin:Number(settings.waterAdmin)||0,waterPerM3:Number(settings.waterPerM3)||0};
    updates[`billing_runs/${period}/recordedBy`]=recordedBy||null;
    const verifyPaths=[`billing_runs/${period}/status`,`bills/${period}`];
    for(const [id] of active) verifyPaths.push(`arrearsLedger/${id}/${period}`);
    if(Object.keys(updates).some(path=>path.startsWith("deposits/"))) verifyPaths.push("deposits");
    if(Object.keys(updates).some(path=>path.startsWith("deposit_ledger/"))) verifyPaths.push("deposit_ledger");
    if(Object.keys(updates).some(path=>path.startsWith(`paymentsByMonth/${period}/`))) verifyPaths.push(`paymentsByMonth/${period}`);
    await writeAndVerify(updates,verifyPaths);
    primaryCommitted=true;
    for(const item of summaryDeltas)await retryIdempotent(()=>applyMonthlySummaryDelta(period,item.id,{type:"income",category:item.category,amount:item.amount,date:period+"-01",description:item.description}));
    for(const [id] of active){
      const row=updates[`bills/${period}/${id}`]||{};
      for(const cat of ["kas","air","sampah"])if(row[cat])await retryIdempotent(()=>setHouseholdArrearPeriod(id,period,cat,row[cat].remaining,cat==="air"?{airUsageM3:row.air.usage,sanctionApplied:row.air.sanctionApplied,sanctionReason:row.air.sanctionReason,sanctionAmount:row.air.sanctionAmount}:{}));
    }
    await update(lockRef,{status:"completed",completedAt:Date.now()});
    await refreshPublicSnapshotSafely();
    return {period,householdCount:billableHouseholdCount};
  } catch(error) {
    await set(lockRef,{status:primaryCommitted?"needs_reconciliation":"failed",failedAt:Date.now(),recordedBy:recordedBy||null,error:String(error.message||error)});
    throw error;
  }
}

export async function importWaterStatement({period,rows,recordedBy}) {
  if(!db) throw new Error("Firebase belum dikonfigurasi.");
  if(!validPeriod(period)) throw new Error("Periode impor tidak valid.");
  if(!Array.isArray(rows)||!rows.length) throw new Error("Tidak ada baris data untuk diimpor.");
  const lockRef=root(`water_import_runs/${period}`);
  const claim=await runTransaction(lockRef,current=>{
    if(current && current.status!=="failed") return;
    return {status:"processing",startedAt:Date.now(),recordedBy:recordedBy||null,rowCount:rows.length};
  },{applyLocally:false});
  if(!claim.committed) throw new Error(claim.snapshot.val()?.status==="completed"?"Data meter periode ini sudah pernah diimpor.":"Impor periode ini sedang diproses atau perlu pemeriksaan.");
  let primaryCommitted=false;
  try{
    const homes=await getHouseholds();
    const norm=s=>String(s||"").toLowerCase().replace(/[^a-z0-9]/g,"");
    const byBlock=new Map(Object.entries(homes).map(([id,h])=>[norm(h.block),{id,...h}]));
    const updates={},now=Date.now(),createdIds=new Set();
    let created=0,matched=0,meters=0,charges=0,needsReview=0;
    const seen=new Set();
    for(const row of rows){
      const block=String(row.block||"").trim();
      if(!block) {needsReview++;continue;}
      const key=norm(block);
      if(seen.has(key)) throw new Error(`Blok duplikat dalam file: ${block}`);
      seen.add(key);
      let house=byBlock.get(key);
      if(!house){
        const id=push(root("households")).key;
        const initial=Number.isFinite(Number(row.previousMeter))?Number(row.previousMeter):0;
        house={id,block,headName:String(row.headName||"Belum dilengkapi").trim()||"Belum dilengkapi",address:"Perlu dilengkapi",phone:"",whatsapp:{primaryNumber:"",enabled:false},initialWaterMeter:initial,currentWaterMeter:initial,status:"active",members:{head:{name:String(row.headName||"Belum dilengkapi"),relation:"kepala_keluarga",status:"active"}},createdAt:now,updatedAt:now,importedFrom:"water_statement"};
        updates[`households/${id}`]=house;byBlock.set(key,house);createdIds.add(id);created++;
      }else matched++;
      if(!isHouseholdBillingEnabled(house,"air")){needsReview++;continue;}
      const hasMeters=row.previousMeter!==null&&row.previousMeter!==""&&row.currentMeter!==null&&row.currentMeter!=="";
      const previous=hasMeters?Number(row.previousMeter):null;
      const current=hasMeters?Number(row.currentMeter):null;
      if(hasMeters&&(!Number.isFinite(previous)||!Number.isFinite(current)||current<previous)) throw new Error(`Angka meter tidak valid untuk blok ${block}`);
      const usage=hasMeters?Number((current-previous).toFixed(3)):Number(row.usage)||0;
      const amount=row.amount===null||row.amount===""||row.amount===undefined?null:Number(row.amount);
      if(amount!==null&&(!Number.isFinite(amount)||amount<0))throw new Error(`Nominal tagihan tidak valid untuk blok ${block}`);
      if(hasMeters||amount!==null){
        const reading={period,householdId:house.id,previousMeter:previous,currentMeter:current,usage,rate:null,adminAmount:null,usageAmount:null,totalAmount:amount,source:"imported_statement",recordedBy:recordedBy||null,createdAt:now,amountNeedsReview:amount===null};
        updates[`water_readings/${period}/${house.id}`]=reading;meters++;
        if(amount!==null){
          const existingBill=await read(`bills/${period}/${house.id}`);
          if(existingBill?.air)throw new Error(`Tagihan air ${block} periode ${period} sudah ada. Impor dibatalkan agar tidak menimpa pembayaran.`);
          const air={amount,adminAmount:null,usage,previousMeter:previous,currentMeter:current,paidAmount:0,remaining:amount,status:amount>0?"unpaid":"paid",createdAt:now,source:"imported_statement"};
          updates[`bills/${period}/${house.id}/air`]=air;
          updates[`arrearsLedger/${house.id}/${period}/air`]=amount;
          const invoice=buildInvoiceJournal({id:"invoice_"+period+"_"+house.id+"_air",period,date:period+"-01",householdId:house.id,category:"air",amount,createdAt:now});
          if(invoice)updates["journal_entries/"+invoice.id]=invoice;
          charges++;
        }else needsReview++;
        if(hasMeters){
          const currentLatest=Number(house.currentWaterMeter??house.initialWaterMeter)||0;
          if(!house.currentWaterMeter||currentLatest<=current){
            if(createdIds.has(house.id)){
              // New household is already written at its parent path in this same multipath update.
              house.currentWaterMeter=current;
              house.updatedAt=now;
            }else{
              updates[`households/${house.id}/currentWaterMeter`]=current;
              updates[`households/${house.id}/updatedAt`]=now;
            }
          }
        }
      }else needsReview++;
    }
    updates[`water_import_runs/${period}`]={status:"processing",period,recordedBy:recordedBy||null,rowCount:rows.length,created,matched,meters,charges,needsReview};
    await writeAndVerify(updates,[`water_import_runs/${period}/status`]);
    primaryCommitted=true;
    for(const row of rows){
      const blockKey=norm(row.block);
      const house=byBlock.get(blockKey);
      if(house&&row.amount!==null&&row.amount!==undefined){await retryIdempotent(()=>setHouseholdArrearPeriod(house.id,period,"air",Number(row.amount)||0,{airUsageM3:Number(row.usage)||0}));await retryIdempotent(()=>applyDepositToWaterBill(period,house.id,recordedBy));}
    }
    await update(lockRef,{status:"completed",completedAt:Date.now()});
    await refreshPublicSnapshotSafely();
    return {period,rowCount:rows.length,created,matched,meters,charges,needsReview};
  }catch(error){
    await set(lockRef,{status:primaryCommitted?"needs_reconciliation":"failed",failedAt:Date.now(),recordedBy:recordedBy||null,error:String(error.message||error)});
    if(primaryCommitted)throw new Error("Data impor utama sudah tersimpan, tetapi sinkronisasi lanjutan gagal. Status dikunci untuk pemeriksaan; jangan impor ulang. Detail: "+error.message);
    throw error;
  }
}
export async function editWaterReading({period,householdId,currentMeter,recordedBy}) {
  if(!db) throw new Error("Firebase belum dikonfigurasi.");
  if(!validPeriod(period)) throw new Error("Periode tidak valid.");
  const value=Number(currentMeter);
  if(!Number.isFinite(value)||value<0) throw new Error("Angka meter akhir tidak valid.");
  const [house,settings,bill,existing]=await Promise.all([
    read(`households/${householdId}`),getBillingSettings(),read(`bills/${period}/${householdId}/air`),read(`water_readings/${period}/${householdId}`)
  ]);
  if(!house||!existing) throw new Error("Data rumah atau catatan meter tidak ditemukan.");
  const baseBill=bill||{amount:0,paidAmount:0,remaining:0,status:"unpaid"};
  const previous=Number(existing.previousMeter??house.currentWaterMeter??house.initialWaterMeter)||0;
  if(value<previous) throw new Error(`Meter akhir tidak boleh lebih kecil dari meter awal (${previous}).`);
  const usage=Number((value-previous).toFixed(3));
  const rate=Number(existing.rate??settings.waterPerM3)||0;
  const admin=Number(existing.adminAmount??bill?.adminAmount??settings.waterAdmin)||0;
  const billedUsage=Math.max(usage,Number(baseBill.sanctionUsage)||0);
  const usageAmount=Math.round(billedUsage*rate),fixedSanction=baseBill.sanctionApplied&&baseBill.sanctionMode==="fixed_amount"?Math.max(0,Number(baseBill.sanctionAmount)||0):0,total=admin+usageAmount+fixedSanction;
  const paid=Number(baseBill.paidAmount)||0;
  if(total<paid)throw new Error("Nominal hasil koreksi lebih kecil daripada jumlah yang sudah dibayar. Penyesuaian kelebihan bayar/deposit harus diselesaikan dahulu agar saldo tidak salah.");
  const remaining=Math.max(0,total-paid),timestamp=Date.now();
  const reading={...existing,period,householdId,previousMeter:previous,currentMeter:value,usage,billedUsage,rate,adminAmount:admin,usageAmount,fixedSanctionAmount:fixedSanction,totalAmount:total,amountNeedsReview:false,recordedBy:recordedBy||null,updatedAt:timestamp};
  const updates={};
  updates[`water_readings/${period}/${householdId}`]=reading;
  updates[`households/${householdId}/currentWaterMeter`]=value;
  updates[`bills/${period}/${householdId}/air`]={...baseBill,previousMeter:previous,currentMeter:value,usage,billedUsage,rate,adminAmount:admin,usageAmount,amount:total,remaining,paidAmount:paid,status:remaining===0?"paid":paid>0?"partial":"unpaid",meterRecordedAt:timestamp};
  const logRef=push(root("audit_logs"));
  updates[`audit_logs/${logRef.key}`]={type:"water_meter_corrected",period,householdId,previousMeter:previous,oldCurrentMeter:existing.currentMeter,newCurrentMeter:value,usage,totalAmount:total,recordedBy:recordedBy||null,createdAt:timestamp};
  const adjustment=buildInvoiceAdjustmentJournal({id:"water_adjustment_"+period+"_"+householdId+"_"+timestamp,period,date:period+"-01",householdId,category:"air",delta:total-(Number(bill?.amount)||0),createdAt:timestamp});
  if(adjustment)updates["journal_entries/"+adjustment.id]=adjustment;
  await writeAndVerify(updates,[`water_readings/${period}/${householdId}`,`bills/${period}/${householdId}/air`,`households/${householdId}/currentWaterMeter`]);
  await retryIdempotent(()=>setHouseholdArrearPeriod(householdId,period,"air",remaining,{airUsageM3:usage}));
  await retryIdempotent(()=>applyDepositToWaterBill(period,householdId,recordedBy));
  await refreshPublicSnapshotSafely();
  return reading;
}

export async function saveWaterReading({period,householdId,currentMeter,recordedBy}) {
  if(!db) throw new Error("Firebase belum dikonfigurasi.");
  if(!validPeriod(period)) throw new Error("Periode tidak valid.");
  const value=Number(currentMeter);
  if(!Number.isFinite(value)||value<0) throw new Error("Angka meter akhir tidak valid.");
  const [house,settings,bill,existingReading]=await Promise.all([
    read(`households/${householdId}`),getBillingSettings(),read(`bills/${period}/${householdId}/air`),read(`water_readings/${period}/${householdId}`)
  ]);
  if(!house) throw new Error("Data rumah tidak ditemukan.");
  if(!isHouseholdBillingEnabled(house,"air")) throw new Error("Kewajiban Air rumah ini sedang OFF. Aktifkan kembali sebelum mencatat meter/tagihan baru.");
  if(!bill) throw new Error("Tagihan periode ini belum dibuat. Buat tagihan bulan berjalan terlebih dahulu.");
  if(existingReading) throw new Error("Meter air rumah ini sudah dicatat untuk periode tersebut. Koreksi harus dilakukan melalui prosedur koreksi, bukan input ulang.");
  const previous=Number(house.currentWaterMeter??house.initialWaterMeter)||0;
  if(value<previous) throw new Error(`Meter akhir tidak boleh lebih kecil dari meter awal (${previous}).`);
  const usage=Number((value-previous).toFixed(3));
  const rate=Number(settings.waterPerM3)||0;
  const admin=Number(bill.adminAmount??settings.waterAdmin)||0;
  const billedUsage=Math.max(usage,Number(bill.sanctionUsage)||0);
  const usageAmount=Math.round(billedUsage*rate);
  const fixedSanction=bill.sanctionApplied&&bill.sanctionMode==="fixed_amount"?Math.max(0,Number(bill.sanctionAmount)||0):0;
  const total=admin+usageAmount+fixedSanction;
  const paid=Number(bill.paidAmount)||0;
  const remaining=Math.max(0,total-paid);
  const timestamp=Date.now();
  const reading={period,householdId,previousMeter:previous,currentMeter:value,usage,billedUsage,rate,adminAmount:admin,usageAmount,fixedSanctionAmount:fixedSanction,totalAmount:total,sanctionApplied:!!bill.sanctionApplied,sanctionMode:bill.sanctionMode||null,sanctionReason:bill.sanctionReason||"",sanctionAmount:Math.max(0,Number(bill.sanctionAmount)||0),recordedBy:recordedBy||null,createdAt:timestamp};
  const updates={};
  updates[`water_readings/${period}/${householdId}`]=reading;
  updates[`households/${householdId}/currentWaterMeter`]=value;
  updates[`bills/${period}/${householdId}/air`]={...bill,previousMeter:previous,currentMeter:value,usage,billedUsage,rate,adminAmount:admin,usageAmount,amount:total,remaining,paidAmount:paid,status:remaining===0?"paid":paid>0?"partial":"unpaid",meterRecordedAt:timestamp};
  const logRef=push(root("audit_logs"));
  updates[`audit_logs/${logRef.key}`]={type:"water_meter_recorded",period,householdId,previousMeter:previous,currentMeter:value,usage,totalAmount:total,recordedBy:recordedBy||null,createdAt:timestamp};
  const adjustment=buildInvoiceAdjustmentJournal({id:"water_adjustment_"+period+"_"+householdId+"_"+timestamp,period,date:period+"-01",householdId,category:"air",delta:total-(Number(bill.amount)||0),createdAt:timestamp});
  if(adjustment)updates["journal_entries/"+adjustment.id]=adjustment;
  await writeAndVerify(updates,[`water_readings/${period}/${householdId}`,`bills/${period}/${householdId}/air`,`households/${householdId}/currentWaterMeter`]);
  await retryIdempotent(()=>setHouseholdArrearPeriod(householdId,period,"air",remaining,{airUsageM3:usage}));
  await retryIdempotent(()=>applyDepositToWaterBill(period,householdId,recordedBy));
  await refreshPublicSnapshotSafely();
  return reading;
}

export async function getBillingSettings() {
  const saved=await read("settings/billingRates") || {};
  return {kasMonthly:0,waterAdmin:0,waterPerM3:0,sampahMonthly:0,goLivePeriod:new Date().toISOString().slice(0,7),...saved,waterSanction:{enabled:false,unpaidMonths:3,missingMeterMonths:2,mode:"highest_usage",fixedAmount:0,...(saved.waterSanction||{})}};
}
export async function saveBillingSettings(values) {
  if (!db) throw new Error("Firebase belum dikonfigurasi.");
  const [previous,allBalances,deposits,depositLedger,billingRuns,bills]=await Promise.all([
    getBillingSettings(),read("category_balances"),read("deposits"),read("deposit_ledger"),read("billing_runs"),read("bills")
  ]);
  const openingBalances = {
    kas: Math.max(0, Number(values.openingKas) || 0),
    air: Math.max(0, Number(values.openingAir) || 0),
    sampah: Math.max(0, Number(values.openingSampah) || 0)
  };
  const goLivePeriod=validPeriod(values.goLivePeriod)?values.goLivePeriod:(previous.goLivePeriod||new Date().toISOString().slice(0,7));
  const oldGoLive=validPeriod(previous.goLivePeriod)?previous.goLivePeriod:goLivePeriod;
  if(goLivePeriod!==oldGoLive){
    const hasBilling=Object.keys(billingRuns||{}).length>0||Object.keys(bills||{}).length>0;
    if(hasBilling)throw new Error("Bulan mulai aplikasi tidak dapat diubah setelah tagihan/periode pembukuan terbentuk. Gunakan koreksi saldo awal, bukan menggeser periode.");
  }
  if(values.waterSanctionEnabled===true&&values.waterSanctionMode==="fixed_amount"&&Math.max(0,Number(values.waterSanctionFixedAmount)||0)<=0)throw new Error("Nominal sanksi tetap harus lebih dari Rp 0.");
  const clean = {
    kasMonthly: Math.max(0, Number(values.kasMonthly) || 0),
    waterAdmin: Math.max(0, Number(values.waterAdmin) || 0),
    waterPerM3: Math.max(0, Number(values.waterPerM3) || 0),
    sampahMonthly: Math.max(0, Number(values.sampahMonthly) || 0),
    waterSanction:{enabled:values.waterSanctionEnabled===true,unpaidMonths:Math.max(1,Math.min(24,Math.floor(Number(values.waterSanctionUnpaidMonths)||3))),missingMeterMonths:Math.max(1,Math.min(24,Math.floor(Number(values.waterSanctionMissingMeterMonths)||2))),mode:values.waterSanctionMode==="fixed_amount"?"fixed_amount":"highest_usage",fixedAmount:Math.max(0,Number(values.waterSanctionFixedAmount)||0)},
    goLivePeriod,
    openingBalances,
    updatedAt: Date.now()
  };
  const updates = {"settings/billingRates": clean};
  const cash={...openingBalances},openingDeposits={kas:0,air:0,sampah:0};
  for(const cat of ["kas","air","sampah"]){
    const oldOpening=Number(previous.openingBalances?.[cat])||0,nextOpening=openingBalances[cat];
    const current=allBalances?.[cat]||{};
    updates[`category_balances/${cat}`]={
      ...current,openingBalance:nextOpening,
      balance:(Number(current.balance)||0)+(nextOpening-oldOpening),updatedAt:Date.now()
    };
    openingDeposits[cat]=Object.entries(deposits||{}).reduce((sum,[householdId,cats])=>{
      const currentDeposit=Number(cats?.[cat])||0;
      const movement=Object.values(depositLedger||{}).filter(row=>{
        const rowPeriod=validPeriod(row?.period)?row.period:(String(row?.date||"").slice(0,7));
        return row?.householdId===householdId&&row?.category===cat&&validPeriod(rowPeriod)&&rowPeriod>=goLivePeriod;
      }).reduce((n,row)=>n+(Number(row?.amount)||0),0);
      return sum+Math.max(0,currentDeposit-movement);
    },0);
  }
  const openingId="opening_balance_"+goLivePeriod;
  const openingJournal=buildOpeningJournal({id:openingId,period:goLivePeriod,date:goLivePeriod+"-01",cash,receivables:{},deposits:openingDeposits,createdAt:Date.now()});
  updates["journal_entries/"+openingId]=openingJournal||null;
  if(oldGoLive!==goLivePeriod)updates["journal_entries/opening_balance_"+oldGoLive]=null;
  const logRef=push(root("audit_logs"));
  updates[`audit_logs/${logRef.key}`]={type:"opening_balances_updated",openingBalances,goLivePeriod,openingDeposits,createdAt:Date.now()};
  await writeAndVerify(updates,[`settings/billingRates`]);
  await refreshPublicSnapshotSafely();
  return clean;
}

async function calculateFinancialPosition({balances=null,deposits=null,advances=null}={}) {
  const [cashRows,depositRows,advanceRows]=await Promise.all([
    balances===null?read("category_balances"):balances,
    deposits===null?read("deposits"):deposits,
    advances===null?read("fixed_advance_payments"):advances
  ]);
  const advancePeriods=[...new Set(Object.values(advanceRows||{}).flatMap(row=>Object.keys(row||{}).filter(validPeriod)))];
  const billRowsByPeriod={};
  await Promise.all(advancePeriods.map(async period=>{billRowsByPeriod[period]=await read("bills/"+period)||{};}));
  const result={};
  for(const category of ["kas","air","sampah"]){
    const cashBalance=Number(cashRows?.[category]?.balance)||0;
    const depositLiability=Object.values(depositRows||{}).reduce((sum,row)=>sum+Math.max(0,Number(row?.[category])||0),0);
    let advanceLiability=0;
    for(const [householdId,periods] of Object.entries(advanceRows||{})){
      for(const [period,categories] of Object.entries(periods||{})){
        const advance=categories?.[category];
        if(!advance||!validPeriod(period))continue;
        const amount=Math.max(0,Number(advance.amount)||0);
        if(!amount)continue;
        const bill=billRowsByPeriod[period]?.[householdId]?.[category];
        const applied=!!bill&&((!!advance.paymentId&&bill.advancePaymentId===advance.paymentId)||(!!bill.advancePaidAt&&Number(bill.paidAmount)>=amount));
        if(!applied)advanceLiability+=amount;
      }
    }
    result[category]={cashBalance,depositLiability,advanceLiability,availableBalance:calculateAvailableBalance({cashBalance,depositLiability,advanceLiability})};
  }
  result.totals=["kas","air","sampah"].reduce((out,category)=>{
    for(const key of ["cashBalance","depositLiability","advanceLiability","availableBalance"])out[key]+=result[category][key];
    return out;
  },{cashBalance:0,depositLiability:0,advanceLiability:0,availableBalance:0});
  return result;
}
export async function getFinancialPosition(){return calculateFinancialPosition();}

export async function deleteExpense({period,expenseId,recordedBy}) {
  if(!db)throw new Error("Firebase belum dikonfigurasi.");
  if(!validPeriod(period)||!expenseId||String(expenseId).includes("/"))throw new Error("Transaksi pengeluaran tidak valid.");
  const [record,allTransactions,balances,journals]=await Promise.all([
    read(`expensesByMonth/${period}/${expenseId}`),
    read(`transactionsByMonth/${period}`),
    read("category_balances"),
    read("journal_entries")
  ]);
  if(!record)throw new Error("Transaksi sudah tidak ditemukan. Muat ulang riwayat.");
  const category=record.category,amount=Number(record.amount)||0;
  if(!["kas","air","sampah"].includes(category)||amount<=0)throw new Error("Data transaksi tidak valid; penghapusan dibatalkan.");
  const balance=balances?.[category]||{};
  const current=Number(balance.balance)||0;
  const expenseTotal=Number(balance.expense)||0;
  if(expenseTotal<amount)throw new Error("Saldo akumulasi pengeluaran tidak cocok. Transaksi tidak dihapus agar pembukuan tidak rusak.");
  const matchingTransactions=Object.entries(allTransactions||{}).filter(([id,row])=>
    row?.type==="expense"&&(row?.referenceId===expenseId||id===expenseId)
  );
  const updates={
    [`expensesByMonth/${period}/${expenseId}`]:null,
    [`category_balances/${category}`]:{...balance,balance:current+amount,expense:expenseTotal-amount,updatedAt:Date.now()}
  };
  for(const [id] of matchingTransactions)updates[`transactionsByMonth/${period}/${id}`]=null;
  const journalId="expense_"+expenseId;
  if(journals?.[journalId])updates[`journal_entries/${journalId}`]=null;
  const log=push(root("audit_logs"));
  updates[`audit_logs/${log.key}`]={type:"expense_deleted",expenseId,period,category,amount,description:String(record.description||""),recordedBy:recordedBy||null,createdAt:Date.now()};
  await writeAndVerify(updates,[`category_balances/${category}`]);
  const summaryRef=root(`financeSummaryByMonth/${period}`);
  const result=await runTransaction(summaryRef,currentSummary=>{
    if(!currentSummary)return currentSummary;
    const summary=currentSummary;
    const item=summary.expenseItems?.[expenseId];
    if(item){
      summary.expenses=Math.max(0,(Number(summary.expenses)||0)-amount);
      if(summary.byCategory?.[category])summary.byCategory[category].expenses=Math.max(0,(Number(summary.byCategory[category].expenses)||0)-amount);
      delete summary.expenseItems[expenseId];
    }
    if(summary.applied)delete summary.applied[expenseId];
    summary.updatedAt=Date.now();
    return summary;
  },{applyLocally:false});
  if(!result.committed)throw new Error("Transaksi dihapus, tetapi ringkasan bulanan belum tersinkron. Tekan Perbarui Publik; jangan hapus ulang.");
  await refreshPublicSnapshotSafely();
  return {period,expenseId,category,amount};
}

export async function createExpense({category, amount, date, description, proof, recordedBy}) {
  if (!db) throw new Error("Firebase belum dikonfigurasi.");
  if (!["kas","air","sampah"].includes(category)) throw new Error("Pilih sumber dana yang valid.");
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) throw new Error("Nominal pengeluaran harus lebih dari nol.");
  if (!String(description||"").trim()) throw new Error("Keterangan pengeluaran wajib diisi.");
  if (!String(proof||"").trim()) throw new Error("Bukti pengeluaran wajib diisi.");
  const period=String(date || new Date().toISOString().slice(0,10)).slice(0,7);
  if(!validPeriod(period)) throw new Error("Tanggal pengeluaran tidak valid.");
  const expenseRef = push(root(`expensesByMonth/${period}`));
  const txRef = push(root(`transactionsByMonth/${period}`));
  const [balances,deposits,advances]=await Promise.all([
    read("category_balances"),read("deposits"),read("fixed_advance_payments")
  ]);
  const position=await calculateFinancialPosition({balances,deposits,advances});
  const balance=balances?.[category]||{};
  const currentBalance=Number(position[category]?.cashBalance)||0;
  const availableBalance=Number(position[category]?.availableBalance)||0;
  if(availableBalance<value) throw new Error(`Dana bebas ${"Rp "+new Intl.NumberFormat("id-ID").format(availableBalance)} tidak mencukupi. Saldo kas ${"Rp "+new Intl.NumberFormat("id-ID").format(currentBalance)}, deposit warga ${"Rp "+new Intl.NumberFormat("id-ID").format(position[category]?.depositLiability||0)}, dan uang muka ${"Rp "+new Intl.NumberFormat("id-ID").format(position[category]?.advanceLiability||0)}.`);
  const timestamp = Date.now();
  const record = {id:expenseRef.key, category, amount:value, date:date || new Date().toISOString().slice(0,10), description:String(description).trim(), proof:String(proof).trim(), recordedBy:recordedBy || null, createdAt:timestamp};
  const updates = {};
  updates[`expensesByMonth/${period}/${expenseRef.key}`] = record;
  const journal=buildExpenseJournal({id:"expense_"+expenseRef.key,period,date:record.date,category,amount:value,description:record.description,createdAt:timestamp});
  if(journal)updates[`journal_entries/${journal.id}`]=journal;
  updates[`transactionsByMonth/${period}/${txRef.key}`] = {...record, id:txRef.key, type:"expense", referenceId:expenseRef.key};
  updates[`category_balances/${category}`] = {...balance, balance:currentBalance-value, expense:(Number(balance.expense)||0)+value, updatedAt:timestamp};
  const logRef = push(root("audit_logs"));
  updates[`audit_logs/${logRef.key}`] = {type:"expense_created", expenseId:expenseRef.key, transactionId:txRef.key, category, amount:value, recordedBy:recordedBy||null, createdAt:timestamp};
  await writeAndVerify(updates,[`expensesByMonth/${period}/${expenseRef.key}`,`transactionsByMonth/${period}/${txRef.key}`,`category_balances/${category}`]);
  let summarySyncPending=false;
  try{await applyMonthlySummaryDelta(period,expenseRef.key,{type:"expense",category,amount:value,date:record.date,description:record.description});}
  catch(firstError){
    try{await applyMonthlySummaryDelta(period,expenseRef.key,{type:"expense",category,amount:value,date:record.date,description:record.description});}
    catch(secondError){summarySyncPending=true;console.error("Pengeluaran tersimpan tetapi ringkasan bulanan tertunda:",firstError,secondError);}
  }
  await refreshPublicSnapshotSafely();
  return {...record,summarySyncPending};
}


/**
 * Publishes a deliberately limited public projection.
 * Never includes resident names, phone numbers, family members, or payment details.
 * Public pages read only /public_views; private source nodes remain auth-only.
 */
export async function publishPublicSnapshot(currentPeriod, households, balances, financeSummaryByMonth, arrearsSummary, arrearsLedger={}, announcement=null, goLivePeriod=null) {
  if (!db) throw new Error("Firebase belum dikonfigurasi.");
  if(announcement===null) announcement=await read("public_views/announcement");
  const allOutstanding={};
  let totalOutstanding=0;
  const householdIds=new Set([...Object.keys(arrearsSummary||{}),...Object.keys(arrearsLedger||{})]);
  for(const id of householdIds){
    const ledger=arrearsLedger?.[id]||{};
    const validPeriods=Object.keys(ledger).filter(p=>validPeriod(p)&&p<=currentPeriod).sort();
    const hasLedger=validPeriods.length>0;
    const value=arrearsSummary?.[id]||{};
    const totals={kas:0,air:0,sampah:0,periodCount:0};
    const details={kas:{amount:0,periodCount:0,periods:[]},air:{amount:0,periodCount:0,periods:[],usageM3:0},sampah:{amount:0,periodCount:0,periods:[]}};
    if(hasLedger){
      for(const period of validPeriods){
        const row=ledger[period]||{};
        let hasDue=false;
        for(const cat of ["kas","air","sampah"]){
          const amount=Math.max(0,Number(row?.[cat])||0);
          totals[cat]+=amount;
          if(amount>0){
            hasDue=true;
            details[cat].amount+=amount;
            details[cat].periodCount++;
            details[cat].periods.push(period);
            if(cat==="air"){details.air.usageM3+=Math.max(0,Number(row?.airUsageM3)||0);if(row?.sanctionApplied){details.air.sanctions=details.air.sanctions||[];details.air.sanctions.push({period,reason:String(row.sanctionReason||"Sanksi Air"),amount:Math.max(0,Number(row.sanctionAmount)||0)});}}
          }
        }
        if(hasDue)totals.periodCount++;
      }
    }else{
      // Compatibility fallback for older summary-only records without monthly detail.
      for(const cat of ["kas","air","sampah"]){
        totals[cat]=Math.max(0,Number(value?.[cat])||0);
        if(totals[cat]>0){details[cat].amount=totals[cat];details[cat].periodCount=Math.max(0,Number(value?.periodCount)||0);}
      }
      totals.periodCount=Math.max(0,Number(value?.periodCount)||0);
    }
    const total=totals.kas+totals.air+totals.sampah;
    if(!total)continue;
    const house=households?.[id]||{};
    allOutstanding[id]={label:String(house.block||"Rumah terdaftar").slice(0,60),kas:totals.kas,air:totals.air,sampah:totals.sampah,total,periodCount:totals.periodCount,details};
    totalOutstanding+=total;
  }
  const categoryTotals={};
  for(const category of ["kas","sampah","air"]){
    const b=balances?.[category]||{};
    categoryTotals[category]={balance:Number(b.balance)||0,income:Number(b.income)||0,expense:Number(b.expense)||0,cashBalance:Number(b.cashBalance??b.balance)||0,depositLiability:Number(b.depositLiability)||0,advanceLiability:Number(b.advanceLiability)||0};
  }
  const publicCategoryLabel=category=>({kas:"Kas RT",air:"Air",sampah:"Sampah"})[category]||"Lainnya";
  const financeByMonth={};
  for(const [period,summary] of Object.entries(financeSummaryByMonth||{})){
    const incomeItems=Object.values(summary?.byCategory||{}).flatMap(x=>x.incomeItems||[]).map(x=>({...x,description:String(x.description||("Pemasukan "+publicCategoryLabel(x.category))).slice(0,120)}));
    const expenseItems=Object.values(summary?.byCategory||{}).flatMap(x=>x.expenseItems||[]).map(x=>({...x,description:String(x.description||("Pengeluaran "+publicCategoryLabel(x.category))).slice(0,120)}));
    const byCategory={};
    for(const category of ["kas","air","sampah"]){
      const saved=summary?.byCategory?.[category]||{};
      const categoryIncome=incomeItems.filter(x=>x.category===category).reduce((sum,x)=>sum+(Number(x.amount)||0),0);
      const categoryExpenses=expenseItems.filter(x=>x.category===category).reduce((sum,x)=>sum+(Number(x.amount)||0),0);
      byCategory[category]={
        income:Number(saved.income??categoryIncome)||0,
        expenses:Number(saved.expenses??categoryExpenses)||0,
        incomeItems:(saved.incomeItems||[]).map(x=>({date:x.date||null,amount:Number(x.amount)||0,description:String(x.description||("Pemasukan "+publicCategoryLabel(category))).slice(0,120)})),
        expenseItems:(saved.expenseItems||[]).map(x=>({date:x.date||null,amount:Number(x.amount)||0,description:String(x.description||("Pengeluaran "+publicCategoryLabel(category))).slice(0,120)}))
      };
    }
    financeByMonth[period]={
      byCategory,
      income:incomeItems,
      expenses:expenseItems,
      totals:{income:Number(summary?.income)||incomeItems.reduce((sum,x)=>sum+(Number(x.amount)||0),0),expenses:Number(summary?.expenses)||expenseItems.reduce((sum,x)=>sum+(Number(x.amount)||0),0)}
    };
  }
  const payload={
    dashboard:{period:currentPeriod,goLivePeriod:validPeriod(goLivePeriod)?goLivePeriod:currentPeriod,householdCount:Object.keys(households||{}).length,outstandingHouseholds:Object.keys(allOutstanding).length,totalOutstanding,categories:categoryTotals,updatedAt:Date.now()},
    allOutstanding,
    financeByMonth,
    ...(announcement?{announcement}:{}),
    updatedAt:Date.now()
  };
  await set(root("public_views"),payload);
  return payload;
}

export async function getPublicDashboard() {
  const [dashboard,financeByMonth]=await Promise.all([
    read("public_views/dashboard"),
    read("public_views/financeByMonth")
  ]);
  if(!dashboard)return null;
  return {...dashboard,financeByMonth:financeByMonth||{}};
}

export async function getPublicBills() {
  return await read("public_views/allOutstanding") || {};
}

/**
 * Rebuilds the public projection from the authoritative private Firebase nodes.
 * Called after billing, meter, payment, and import operations have completed.
 */
export async function buildAnnualSummary(year, recordedBy=null) {
  const y=Number(year);
  if(!Number.isInteger(y)||y<2000||y>new Date().getFullYear()) throw new Error("Tahun rekap tidak valid.");
  const [settings,allMonthly,balances,deposits,advances,arrears]=await Promise.all([
    getBillingSettings(),read("financeSummaryByMonth"),read("category_balances"),read("deposits"),read("fixed_advance_payments"),read("arrearsSummary")
  ]);
  const position=await calculateFinancialPosition({balances,deposits,advances});
  const goLive=validPeriod(settings?.goLivePeriod)?settings.goLivePeriod:`${y}-01`;
  const yearStart=`${y}-01`,periodStart=goLive>yearStart?goLive:yearStart;
  if(periodStart.slice(0,4)!==String(y))throw new Error("Tahun ini berada sebelum bulan mulai aplikasi.");
  const currentPeriod=currentPeriodKey();
  const periodEnd=`${y}-12`<currentPeriod?`${y}-12`:currentPeriod;
  const periods=[];
  for(let p=periodStart;p<=periodEnd;p=nextMonth(p))periods.push(p);
  const categories=["kas","sampah","air"],byCategory={};
  for(const cat of categories){
    const netSinceGoLive=Object.entries(allMonthly||{}).filter(([period])=>period>=goLive&&period<=currentPeriod).reduce((sum,[,row])=>sum+(Number(row?.byCategory?.[cat]?.income)||0)-(Number(row?.byCategory?.[cat]?.expenses)||0),0);
    const baseOpening=position[cat].availableBalance-netSinceGoLive;
    const netBeforeYear=Object.entries(allMonthly||{}).filter(([period])=>period>=goLive&&period<yearStart).reduce((sum,[,row])=>sum+(Number(row?.byCategory?.[cat]?.income)||0)-(Number(row?.byCategory?.[cat]?.expenses)||0),0);
    const opening=baseOpening+netBeforeYear;
    let income=0,expense=0;
    for(const period of periods){
      const item=allMonthly?.[period]?.byCategory?.[cat]||{};
      income+=Math.max(0,Number(item.income)||0);
      expense+=Math.max(0,Number(item.expenses)||0);
    }
    const deposit=Object.values(deposits||{}).reduce((sum,row)=>sum+(Number(row?.[cat])||0),0);
    byCategory[cat]={openingBalance:opening,income,expenses:expense,closingOperatingBalance:opening+income-expense,depositLiability:deposit,cashBalance:position[cat].cashBalance,advanceLiability:position[cat].advanceLiability};
  }
  const arrearsTotals={kas:0,sampah:0,air:0,total:0};
  for(const row of Object.values(arrears||{}))for(const cat of categories)arrearsTotals[cat]+=Math.max(0,Number(row?.[cat])||0);
  arrearsTotals.total=categories.reduce((sum,cat)=>sum+arrearsTotals[cat],0);
  const payload={year:y,periodStart,periodEnd,byCategory,arrearsAtSnapshot:arrearsTotals,cashBalanceAtSnapshot:position.totals.cashBalance,operatingBalanceAtSnapshot:position.totals.availableBalance,depositLiabilityAtSnapshot:position.totals.depositLiability,advanceLiabilityAtSnapshot:position.totals.advanceLiability,generatedAt:Date.now(),generatedBy:recordedBy||null,version:3};
  await writeAndVerify({[`annual_summaries/${y}`]:payload},[`annual_summaries/${y}`]);
  return payload;
}

export function buildPublicFinanceProjection({financeSummary={},paymentsByMonth={},expensesByMonth={},transactionsByMonth={}}){
  const periods=new Set([...Object.keys(financeSummary||{}),...Object.keys(paymentsByMonth||{}),...Object.keys(expensesByMonth||{}),...Object.keys(transactionsByMonth||{})]);
  const labels={kas:"Kas RT",air:"Air",sampah:"Sampah"},result={};
  const n=value=>Math.max(0,Number(value)||0);
  for(const period of periods){
    if(!validPeriod(period))continue;
    const saved=financeSummary?.[period]||{};
    const byCategory={};
    for(const cat of ["kas","air","sampah"])byCategory[cat]={income:0,expenses:0,incomeItems:[],expenseItems:[]};
    const paymentRows=Object.entries(paymentsByMonth?.[period]||{});
    const expenseRows=Object.entries(expensesByMonth?.[period]||{});
    for(const [paymentId,payment] of paymentRows){
      for(const [index,item] of (payment?.items||[]).entries()){
        const cat=item?.category||item?.cat;
        // Corrected month allocations remain in the audit record but must not
        // be counted as current public income.
        if(!byCategory[cat]||item?.advance||item?.correction?.cancelled)continue;
        const cash=n(item.cash);
        const recognized=cat==="air"
          ?(item.cashApplied===undefined?Math.max(0,cash-n(item.surplus)):n(item.cashApplied))
          :cash;
        if(!recognized)continue;
        const billPeriod=validPeriod(item.period)?item.period:period;
        const billMonth=new Date(Number(billPeriod.slice(0,4)),Number(billPeriod.slice(5,7))-1,1).toLocaleDateString("id-ID",{month:"long",year:"numeric"});
        const row={id:paymentId+"_"+index,date:payment.date||null,category:cat,amount:recognized,description:"Pembayaran warga · "+labels[cat]+" (tagihan "+billMonth+")"};
        byCategory[cat].incomeItems.push(row);
        byCategory[cat].income+=recognized;
      }
    }
    // Advance payments become recognized only when they are applied to a bill.
    for(const [id,row] of Object.entries(saved.incomeItems||{})){
      if(!/(penerapan pembayaran di muka|pelunasan tagihan air dari deposit)/i.test(String(row?.description||"")))continue;
      const cat=row.category;if(!byCategory[cat]||byCategory[cat].incomeItems.some(x=>x.id===id))continue;
      const item={id,date:row.date||null,category:cat,amount:n(row.amount),description:String(row.description).slice(0,120)};
      if(item.amount){byCategory[cat].incomeItems.push(item);byCategory[cat].income+=item.amount;}
    }
    for(const [id,row] of expenseRows){
      const cat=row?.category,amount=n(row?.amount);
      if(!byCategory[cat]||!amount)continue;
      const item={id,date:row.date||null,category:cat,amount,description:String(row.description||("Pengeluaran "+labels[cat])).slice(0,120)};
      byCategory[cat].expenseItems.push(item);byCategory[cat].expenses+=amount;
    }
    // Merge legacy transaction rows that are not represented by a payment/expense record.
    // A month may contain automatic deposit rows in paymentsByMonth and cash payments only in transactionsByMonth.
    const transactionRows=Object.entries(transactionsByMonth?.[period]||{});
    const knownPaymentRefs=new Set(paymentRows.flatMap(([id,row])=>[id,row?.id].filter(Boolean).map(String)));
    const unmatchedPayments=transactionRows.filter(([id,row])=>{
      const type=String(row?.type||"").toLowerCase(),desc=String(row?.description||"");
      return /^(payment|income|pemasukan)$/.test(type)&&row?.status!=="reversed"&&!(/deposit/i.test(desc))&&
        !(row?.referenceId&&knownPaymentRefs.has(String(row.referenceId)));
    });
    // Prefer the explicit cash-receipt row for Air; its companion allocation row may include deposit funds.
    const airCashRefs=new Set(unmatchedPayments.filter(([,row])=>row?.category==="air"&&/penerimaan kas air/i.test(String(row?.description||""))).map(([id,row])=>String(row.referenceId||id)));
    const fallbackGroups=new Map();
    for(const [id,row] of unmatchedPayments){
      const cat=row?.category,amount=n(row?.amount),desc=String(row?.description||"");
      if(!byCategory[cat]||!amount)continue;
      if(cat==="air"&&airCashRefs.size&&!/penerimaan kas air/i.test(desc)&&airCashRefs.has(String(row.referenceId||id)))continue;
      const key=String(row.referenceId||id)+"|"+cat;
      if(!fallbackGroups.has(key))fallbackGroups.set(key,{id,date:row.date||null,category:cat,amount,description:desc.slice(0,120)||("Pembayaran warga · "+labels[cat])});
    }
    for(const item of fallbackGroups.values()){
      byCategory[item.category].incomeItems.push(item);
      byCategory[item.category].income+=item.amount;
    }
    const knownExpenseRefs=new Set(expenseRows.flatMap(([id,row])=>[id,row?.id].filter(Boolean).map(String)));
    for(const [id,row] of transactionRows){
      const type=String(row?.type||"").toLowerCase(),cat=row?.category,amount=n(row?.amount);
      if(!["expense","pengeluaran"].includes(type)||!byCategory[cat]||!amount||
        (row?.referenceId&&knownExpenseRefs.has(String(row.referenceId))))continue;
      const item={id,date:row.date||null,category:cat,amount,description:String(row.description||("Pengeluaran "+labels[cat])).slice(0,120)};
      byCategory[cat].expenseItems.push(item);byCategory[cat].expenses+=amount;
    }
    for(const cat of ["kas","air","sampah"]){
      byCategory[cat].incomeItems.sort((a,b)=>String(a.date||"").localeCompare(String(b.date||"")));
      byCategory[cat].expenseItems.sort((a,b)=>String(a.date||"").localeCompare(String(b.date||"")));
    }
    const income=Object.values(byCategory).flatMap(x=>x.incomeItems);
    const expenses=Object.values(byCategory).flatMap(x=>x.expenseItems);
    result[period]={byCategory,income,expenses,totals:{income:income.reduce((sum,x)=>sum+x.amount,0),expenses:expenses.reduce((sum,x)=>sum+x.amount,0)}};
  }
  return result;
}

export async function refreshPublicSnapshot(currentPeriod, householdsOverride=null) {
  if(!validPeriod(currentPeriod)) throw new Error("Periode publik tidak valid.");
  const [homes,balances,financeSummary,arrearsSummary,arrearsLedger,deposits,advances,transactionsByMonth,paymentsByMonth,expensesByMonth,billingSettings]=await Promise.all([
    householdsOverride||getHouseholds(),
    read("category_balances"),
    read("financeSummaryByMonth"),
    read("arrearsSummary"),
    read("arrearsLedger"),
    read("deposits"),
    read("fixed_advance_payments"),
    read("transactionsByMonth"),
    read("paymentsByMonth"),
    read("expensesByMonth"),
    getBillingSettings()
  ]);
  // Build public monthly income/expense details from actual payment and expense records.
  // Do not let a partial transaction-ledger month suppress the authoritative payment/expense records.
  const publicFinanceSummary=buildPublicFinanceProjection({financeSummary,paymentsByMonth,expensesByMonth,transactionsByMonth});
  const position=await calculateFinancialPosition({balances,deposits,advances});
  const publicBalances={...(balances||{})};
  for(const category of ["kas","air","sampah"]){
    publicBalances[category]={...(balances?.[category]||{}),balance:position[category].availableBalance,cashBalance:position[category].cashBalance,depositLiability:position[category].depositLiability,advanceLiability:position[category].advanceLiability};
  }
  return await publishPublicSnapshot(currentPeriod,homes||{},publicBalances,publicFinanceSummary,arrearsSummary||{},arrearsLedger||{},null,billingSettings?.goLivePeriod||currentPeriod);
}

export async function refreshPublicSnapshotSafely() {
  try { await refreshPublicSnapshot(currentPeriodKey()); return true; }
  catch(error) { console.error("Sinkronisasi tampilan publik tertunda:",error); return false; }
}

const MASTER_DATA_NODES=["households","fixed_advance_payments","bills","payments","paymentsByMonth","payment_lookup","deposits","deposit_ledger","water_readings","expenses","expensesByMonth","transactions","transactionsByMonth","category_balances","whatsapp_notifications","summaries","financeSummaryByMonth","annual_summaries","arrearsLedger","arrearsSummary","billing_runs","water_import_runs","public_views","settings","journal_entries","opening_migrations","opening_migration_records"];
export async function deleteMasterData({mode,period,recordedBy}) {
  if(!db) throw new Error("Firebase belum dikonfigurasi.");
  const stamp=Date.now(),updates={};
  if(mode==="all"){
    for(const node of MASTER_DATA_NODES) updates[node]=null;
    const log=push(root("audit_logs"));
    updates[`audit_logs/${log.key}`]={type:"master_data_deleted_all",recordedBy:recordedBy||null,createdAt:stamp,retainedAuditLog:true};
    await update(ref(db),updates);
    await refreshPublicSnapshotSafely();
    return {mode:"all",deletedNodes:MASTER_DATA_NODES.length};
  }
  if(mode!=="period"||!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(period||""))) throw new Error("Pilih periode yang valid.");
  const p=period,year=Number(p.slice(0,4));
  for(const node of ["bills","paymentsByMonth","expensesByMonth","transactionsByMonth","water_readings","financeSummaryByMonth","billing_runs","water_import_runs"]) updates[`${node}/${p}`]=null;
  const periodOf=row=>{
    const raw=row?.date||row?.period||row?.createdAt||row?.timestamp;
    if(typeof raw==="number")return new Date(raw).toISOString().slice(0,7);
    const s=String(raw||"");if(/^\d{4}-\d{2}/.test(s))return s.slice(0,7);
    const n=Number(s);return Number.isFinite(n)&&n>0?new Date(n).toISOString().slice(0,7):"";
  };
  for(const node of ["payments","expenses","transactions"]){
    const rows=await read(node)||{};
    for(const [id,row] of Object.entries(rows))if(periodOf(row)===p)updates[`${node}/${id}`]=null;
  }

  const ledgers=await read("arrearsLedger")||{};
  for(const [houseId,ledger] of Object.entries(ledgers)){
    if(!ledger?.[p])continue;
    const next={...ledger};delete next[p];
    updates[`arrearsLedger/${houseId}/${p}`]=null;
    const totals={kas:0,air:0,sampah:0,total:0,periodCount:0};
    for(const [month,row] of Object.entries(next)){
      if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))continue;
      let due=false;
      for(const cat of ["kas","air","sampah"]){const n=Math.max(0,Number(row?.[cat])||0);totals[cat]+=n;if(n>0)due=true;}
      if(due)totals.periodCount++;
    }
    totals.total=totals.kas+totals.air+totals.sampah;totals.updatedAt=stamp;
    updates[`arrearsSummary/${houseId}`]=totals;
  }

  // Reverse deposit movements belonging to the deleted month, then keep all other periods intact.
  const [depositLedger,deposits,monthly,balances,settings,annual,journals,advanceRows,paymentLookup]=await Promise.all([
    read("deposit_ledger"),read("deposits"),read("financeSummaryByMonth"),
    read("category_balances"),getBillingSettings(),read("annual_summaries"),
    read("journal_entries"),read("fixed_advance_payments"),read("payment_lookup")
  ]);
  // Remove lookup entries whose bill month or payment-record month is being deleted.
  for(const [householdId,billPeriods] of Object.entries(paymentLookup||{})){
    for(const [billPeriod,categories] of Object.entries(billPeriods||{})){
      for(const category of ["kas","sampah"]){
        for(const [paymentId,paymentPeriod] of Object.entries(categories?.[category]||{})){
          if(billPeriod===p||paymentPeriod===p){
            updates[`payment_lookup/${householdId}/${billPeriod}/${category}/${paymentId}`]=null;
          }
        }
      }
    }
  }
  // Do not delete a prepayment record after it has already settled a later bill.
  for(const [householdId,periods] of Object.entries(advanceRows||{})){
    for(const [targetPeriod,categories] of Object.entries(periods||{})){
      for(const category of ["kas","sampah"]){
        const advance=categories?.[category];
        if(!advance||String(advance.date||"").slice(0,7)!==p)continue;
        const targetBill=await read(`bills/${targetPeriod}/${householdId}/${category}`);
        if(targetBill?.advancePaymentId&&targetBill.advancePaymentId===advance.paymentId){
          throw new Error(`Periode ${p} memiliki pembayaran di muka yang sudah diterapkan ke tagihan ${targetPeriod} (${category}). Periksa dan batalkan penerapan tagihan tujuan terlebih dahulu.`);
        }
        updates[`fixed_advance_payments/${householdId}/${targetPeriod}/${category}`]=null;
      }
    }
  }
  for(const [journalId,entry] of Object.entries(journals||{})){
    if(entry?.period===p)updates[`journal_entries/${journalId}`]=null;
  }
  const removedDeposits={};
  for(const [id,row] of Object.entries(depositLedger||{})){
    if(periodOf(row)!==p)continue;
    updates[`deposit_ledger/${id}`]=null;
    const householdId=row?.householdId,category=row?.category;
    if(!householdId||!["kas","air","sampah"].includes(category))continue;
    const key=`${householdId}/${category}`;
    removedDeposits[key]=(removedDeposits[key]||0)+(Number(row.amount)||0);
  }
  for(const [key,delta] of Object.entries(removedDeposits)){
    const [householdId,category]=key.split("/");
    const current=Number(deposits?.[householdId]?.[category])||0;
    updates[`deposits/${householdId}/${category}`]=Math.max(0,current-delta);
  }

  const remainingMonthly={...(monthly||{})};delete remainingMonthly[p];
  const goLive=validPeriod(settings?.goLivePeriod)?settings.goLivePeriod:"0000-00";
  const remainingJournals=Object.entries(journals||{}).filter(([,entry])=>entry?.period!==p);
  for(const category of ["kas","air","sampah"]){
    const opening=Number(balances?.[category]?.openingBalance??settings?.openingBalances?.[category])||0;
    let income=0,expense=0,cashMovement=0;
    for(const [month,summary] of Object.entries(remainingMonthly)){
      if(month<goLive)continue;
      income+=Number(summary?.byCategory?.[category]?.income)||0;
      expense+=Number(summary?.byCategory?.[category]?.expenses)||0;
    }
    for(const [,entry] of remainingJournals){
      if(entry?.sourceType==="opening_balance"||!validPeriod(entry?.period)||entry.period<goLive)continue;
      for(const line of entry.lines||[]){
        if(line.account===`asset.cash.${category}`)cashMovement+=(Number(line.debit)||0)-(Number(line.credit)||0);
      }
    }
    updates[`category_balances/${category}`]={
      ...(balances?.[category]||{}),openingBalance:opening,balance:opening+cashMovement,
      income,expense,updatedAt:stamp
    };
  }

  // Annual reports are snapshots; invalidate this year and later years after a historical change.
  for(const key of Object.keys(annual||{}))if(Number(key)>=year)updates[`annual_summaries/${key}`]=null;

  const log=push(root("audit_logs"));
  updates[`audit_logs/${log.key}`]={type:"master_data_deleted_period",period:p,recordedBy:recordedBy||null,createdAt:stamp};
  await update(ref(db),updates);
  await refreshPublicSnapshotSafely();
  return {mode:"period",period:p,ledgerHouseholds:Object.keys(ledgers).filter(id=>!!ledgers[id]?.[p]).length,depositBalancesAdjusted:Object.keys(removedDeposits).length};
}


export async function createSpreadsheetBackupPayload() {
  if(!db) throw new Error("Firebase belum dikonfigurasi.");
  const [households,bills,advances,monthly,settings,journals]=await Promise.all([
    read("households"),read("bills"),read("fixed_advance_payments"),
    read("financeSummaryByMonth"),getBillingSettings(),read("journal_entries")
  ]);
  const homes=Object.entries(households||{}).map(([id,home])=>({id,...home}))
    .sort((a,b)=>String(a.block||"").localeCompare(String(b.block||""),"id",{numeric:true,sensitivity:"base"}));
  const periodKeys=[...new Set([
    ...Object.keys(bills||{}),
    ...Object.keys(monthly||{}),
    ...Object.values(advances||{}).flatMap(row=>Object.keys(row||{})),
    ...Object.values(journals||{}).map(entry=>entry?.period).filter(validPeriod)
  ])].filter(validPeriod).sort();
  // Cash position is derived from posted journal lines, not bill totals.
  // Opening-balance journals establish the starting cash; subsequent
  // asset.cash.* debit/credit movements change the running cash position.
  let openingCash=0;
  const cashMovementByPeriod={};
  for(const entry of Object.values(journals||{})){
    const period=entry?.period;
    if(!validPeriod(period))continue;
    for(const line of entry?.lines||[]){
      if(!String(line?.account||"").startsWith("asset.cash."))continue;
      const movement=(Number(line.debit)||0)-(Number(line.credit)||0);
      if(!movement)continue;
      if(entry.sourceType==="opening_balance")openingCash+=movement;
      else{
        const bucket=cashMovementByPeriod[period]||(cashMovementByPeriod[period]={inflow:0,outflow:0});
        if(movement>0)bucket.inflow+=movement;
        else bucket.outflow+=Math.abs(movement);
      }
    }
  }
  const configuredStart=validPeriod(settings?.goLivePeriod)?settings.goLivePeriod:null;
  const years=[...new Set(periodKeys.map(period=>Number(period.slice(0,4))))];
  const currentYear=new Date().getFullYear();
  if(configuredStart)years.push(Number(configuredStart.slice(0,4)));
  years.push(currentYear);
  const sortedYears=[...new Set(years)].filter(year=>year>=2000&&year<=currentYear).sort((a,b)=>a-b);
  const monthNames=["Januari","Februari","Maret","April","Mei","Juni","Juli","Agustus","September","Oktober","November","Desember"];
  const categories=[{key:"kas",label:"Kas RT"},{key:"air",label:"Air"},{key:"sampah",label:"Sampah"}];
  const sheets=[];
  for(const year of sortedYears){
    const periods=Array.from({length:12},(_,index)=>String(year)+"-"+String(index+1).padStart(2,"0"));
    for(const category of categories){
      const rows=[
        [category.label+" · Keuangan Perum Puri Papahan · "+year],
        ["Diperbarui: "+new Date().toLocaleString("id-ID")+" · Sumber data: Firebase Realtime Database"],
        [""],
        ["Alamat/Blok","Nama Kepala Keluarga","Alamat",...monthNames,"Jumlah"]
      ];
      for(const home of homes){
        const monthlyValues=periods.map(period=>{
          const bill=bills?.[period]?.[home.id]?.[category.key]||{};
          const paid=Math.max(0,Number(bill.paidAmount)||0);
          const advancePaid=Math.max(0,Number(advances?.[home.id]?.[period]?.[category.key]?.amount)||0);
          return Math.max(paid,advancePaid);
        });
        rows.push([String(home.block||""),String(home.headName||""),String(home.address||""),...monthlyValues,monthlyValues.reduce((sum,value)=>sum+value,0)]);
      }
      rows.push(["","","","TOTAL",...periods.map(period=>homes.reduce((sum,home)=>{
        const bill=bills?.[period]?.[home.id]?.[category.key]||{};
        const paid=Math.max(0,Number(bill.paidAmount)||0);
        const advancePaid=Math.max(0,Number(advances?.[home.id]?.[period]?.[category.key]?.amount)||0);
        return sum+Math.max(paid,advancePaid);
      },0)),homes.reduce((sum,home)=>sum+periods.reduce((subtotal,period)=>{
        const bill=bills?.[period]?.[home.id]?.[category.key]||{};
        return subtotal+Math.max(Math.max(0,Number(bill.paidAmount)||0),Math.max(0,Number(advances?.[home.id]?.[period]?.[category.key]?.amount)||0));
      },0),0)]);
      sheets.push({name:category.label+" "+year,rows});
    }
    const summaryRows=[
      ["Rekap Setiap Bulan · Keuangan Perum Puri Papahan · "+year],
      ["Diperbarui: "+new Date().toLocaleString("id-ID")+" · Sumber data: Firebase Realtime Database · Posisi kas berdasarkan jurnal kas terposting"],
      [""],
      ["Bulan","Kas RT Masuk","Kas RT Keluar","Air Masuk","Air Keluar","Sampah Masuk","Sampah Keluar","Total Pemasukan","Total Pengeluaran","Saldo Awal Kas Keseluruhan","Kas Masuk Keseluruhan","Kas Keluar Keseluruhan","Saldo Akhir Kas Keseluruhan"]
    ];
    const yearStart=String(year)+"-01";
    let runningCash=openingCash;
    for(const [priorPeriod,movement] of Object.entries(cashMovementByPeriod).sort(([a],[b])=>a.localeCompare(b))){
      if(priorPeriod<yearStart)runningCash+=movement.inflow-movement.outflow;
    }
    const yearOpeningCash=runningCash;
    let yearCashIn=0,yearCashOut=0;
    for(const period of periods){
      const summary=monthly?.[period]||{};
      const values=["kas","air","sampah"].flatMap(key=>[
        Math.max(0,Number(summary?.byCategory?.[key]?.income)||0),
        Math.max(0,Number(summary?.byCategory?.[key]?.expenses)||0)
      ]);
      const income=values[0]+values[2]+values[4],expense=values[1]+values[3]+values[5];
      const cashOpening=runningCash,movement=cashMovementByPeriod[period]||{inflow:0,outflow:0};
      runningCash+=movement.inflow-movement.outflow;
      yearCashIn+=movement.inflow;yearCashOut+=movement.outflow;
      summaryRows.push([monthNames[Number(period.slice(5,7))-1],...values,income,expense,cashOpening,movement.inflow,movement.outflow,runningCash]);
    }
    const detailTotals=Array.from({length:8},(_,index)=>summaryRows.slice(4).reduce((sum,row)=>sum+(Number(row[index+1])||0),0));
    summaryRows.push(["TOTAL",...detailTotals,yearOpeningCash,yearCashIn,yearCashOut,runningCash]);
    sheets.push({name:"Rekap Setiap Bulan "+year,rows:summaryRows});
  }
  return {format:"keuangan-rt-spreadsheet-backup",formatVersion:1,createdAt:new Date().toISOString(),years:sortedYears,sheets};
}

export async function createApplicationBackup() {
  if(!db) throw new Error("Firebase belum dikonfigurasi.");
  const nodes=["households","fixed_advance_payments","bills","payments","paymentsByMonth","deposits","deposit_ledger","water_readings","expenses","expensesByMonth","transactions","transactionsByMonth","category_balances","whatsapp_notifications","summaries","financeSummaryByMonth","annual_summaries","arrearsLedger","arrearsSummary","billing_runs","water_import_runs","public_views","settings","journal_entries","opening_migrations","opening_migration_records","audit_logs"];
  const entries=await Promise.all(nodes.map(async path=>[path,await read(path)]));
  const data=Object.fromEntries(entries);
  const emptyNodes=nodes.filter(path=>data[path]===null);
  return {
    format:"keuangan-perum-puri-papahan-backup",
    formatVersion:1,
    createdAt:new Date().toISOString(),
    projectId:"keuangan-rt-ppp",
    scope:"application-data",
    note:"Backup mencakup data operasional Firebase yang dapat dibaca akun pengurus. Akun Firebase Authentication dan konfigurasi Firebase Rules tidak termasuk.",
    includedNodes:nodes,
    emptyNodes,
    data
  };
}
