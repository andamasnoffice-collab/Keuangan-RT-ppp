import { ref, push } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-database.js";
import { db } from "./firebase.js";
import { read, writeAndVerify, refreshPublicSnapshotSafely } from "./data.js?v=20261205-full-audit2";

const fixedCategories=["kas","sampah"];
const labels={kas:"Kas RT",sampah:"Sampah"};
const validPeriod=value=>/^\d{4}-(0[1-9]|1[0-2])$/.test(String(value||""));
const moneyMonth=period=>{
  const [year,month]=period.split("-").map(Number);
  return new Intl.DateTimeFormat("id-ID",{month:"long",year:"numeric"}).format(new Date(year,month-1,1));
};
const safeNumber=value=>Math.max(0,Number(value)||0);

/**
 * Reverses exactly one paid month allocation, not the whole payment.
 * All writes are one atomic RTDB multi-location update; ambiguous source
 * records or journal shapes are rejected before any write is attempted.
 */
export async function correctFixedPaymentMonth({householdId,category,billPeriod,reason,recordedBy}){
  if(!db||!householdId||!fixedCategories.includes(category)||!validPeriod(billPeriod)||!String(reason||"").trim()){
    throw new Error("Data koreksi tidak lengkap atau tidak valid.");
  }
  const [indexedPayments,bill,balances,arrears,advance]=await Promise.all([
    read("payment_lookup/"+householdId+"/"+billPeriod+"/"+category),
    read("bills/"+billPeriod+"/"+householdId+"/"+category),
    read("category_balances/"+category),read("arrearsLedger/"+householdId),
    read("fixed_advance_payments/"+householdId+"/"+billPeriod+"/"+category)
  ]);
  if(!bill||safeNumber(bill.remaining)>0||safeNumber(bill.paidAmount)<=0){
    throw new Error("Tagihan tidak ditemukan atau tidak berstatus lunas. Muat ulang data.");
  }
  if(advance||bill.advancePaymentId||Number(bill.advancePaidAt)>0){
    throw new Error("Tagihan ini menggunakan pembayaran di muka. Koreksi harus dilakukan melalui pemeriksaan khusus, bukan pembatalan pembayaran biasa.");
  }

  const matches=[];
  const indexedEntries=Object.entries(indexedPayments||{});
  let indexedApplied=0;
  if(indexedEntries.length){
    // Read only indexed records first; scan legacy history only when the index
    // cannot account for the full paid amount on this bill.
    for(const [paymentId,paymentPeriod] of indexedEntries){
      if(!validPeriod(paymentPeriod)||!paymentId)continue;
      const payment=await read("paymentsByMonth/"+paymentPeriod+"/"+paymentId);
      if(payment?.householdId!==householdId||payment.cancelled)continue;
      (Array.isArray(payment.items)?payment.items:[]).forEach((item,index)=>{
        if((item.cat||item.category)===category&&item.period===billPeriod&&!item.advance&&!item.correction?.cancelled){
          const amount=Number(item.applied??item.cash);
          if(Number.isSafeInteger(amount)&&amount>0)indexedApplied+=amount;
          matches.push({paymentPeriod,paymentId,payment,item,index});
        }
      });
    }
  }
  if(!indexedEntries.length||indexedApplied!==Number(bill.paidAmount)){
    // Legacy records may coexist with indexed records. A full scan is only
    // needed when the direct index is absent or does not reconcile to the bill.
    matches.length=0;
    const allPayments=await read("paymentsByMonth");
    for(const [paymentPeriod,payments] of Object.entries(allPayments||{})){
      for(const [paymentId,payment] of Object.entries(payments||{})){
        if(payment?.householdId!==householdId||payment.cancelled)continue;
        (Array.isArray(payment.items)?payment.items:[]).forEach((item,index)=>{
          if((item.cat||item.category)===category&&item.period===billPeriod&&!item.advance&&!item.correction?.cancelled){
            matches.push({paymentPeriod,paymentId,payment,item,index});
          }
        });
      }
    }
  }
  if(matches.length!==1){
    throw new Error(matches.length?"Sumber pembayaran bulan ini tidak unik; perlu pemeriksaan manual.":"Sumber pembayaran bulan ini tidak ditemukan.");
  }
  const {paymentPeriod,paymentId,payment,item,index}=matches[0];
  const rawApplied=Number(item.applied??item.cash),rawCash=Number(item.cash??item.applied);
  const rawPaid=Number(bill.paidAmount),rawBill=Number(bill.amount);
  if(!Number.isSafeInteger(rawApplied)||rawApplied<=0||
     !Number.isSafeInteger(rawCash)||rawCash!==rawApplied||
     !Number.isSafeInteger(rawPaid)||rawPaid<rawApplied||
     !Number.isSafeInteger(rawBill)||rawBill<rawPaid){
    throw new Error("Nominal pembayaran atau data tagihan tidak valid, tidak bulat, atau bukan pembayaran tunai penuh. Koreksi dihentikan.");
  }
  const applied=rawApplied,cash=rawCash;

  const allTransactions=await read("transactionsByMonth/"+paymentPeriod);
  const monthText=moneyMonth(billPeriod);
  const txMatches=Object.entries(allTransactions||{}).filter(([,tx])=>
    tx?.type==="payment"&&tx?.referenceId===paymentId&&tx?.householdId===householdId&&
    tx?.category===category&&String(tx.description||"").includes(monthText)&&safeNumber(tx.amount)===applied&&tx.status!=="reversed"
  );
  if(txMatches.length!==1)throw new Error("Rincian transaksi untuk bulan ini tidak ditemukan secara unik.");

  const journalPath="journal_entries/payment_"+paymentId;
  const journal=await read(journalPath);
  if(!journal||!Array.isArray(journal.lines)||!journal.lines.length){
    throw new Error("Jurnal pembayaran tidak ditemukan. Tidak ada perubahan dilakukan.");
  }
  const cashAccount="asset.cash."+category,arAccount="asset.receivable."+category;
  let cashLeft=cash,arLeft=applied;
  const originalLines=journal.lines.map(line=>({...line}));
  const hasBillPeriodMetadata=originalLines.some(line=>line.category===category&&line.account===arAccount&&validPeriod(line.billPeriod));
  const sameCategoryAllocations=(payment.items||[]).filter(entry=>(entry.cat||entry.category)===category&&!entry.advance&&!entry.correction?.cancelled);
  if(!hasBillPeriodMetadata&&sameCategoryAllocations.length!==1){
    throw new Error("Jurnal lama tidak menyimpan periode pada setiap alokasi. Koreksi transaksi multi-bulan memerlukan pemeriksaan manual.");
  }
  const reversalLines=[];
  for(const line of originalLines){
    if(line.category!==category)continue;
    if(hasBillPeriodMetadata&&line.billPeriod!==billPeriod)continue;
    if(line.account===cashAccount&&safeNumber(line.debit)>0&&cashLeft>0){
      const take=Math.min(safeNumber(line.debit),cashLeft);
      cashLeft-=take;
      reversalLines.push({...line,debit:0,credit:take});
    }
    if(line.account===arAccount&&line.householdId===householdId&&safeNumber(line.credit)>0&&arLeft>0){
      const take=Math.min(safeNumber(line.credit),arLeft);
      arLeft-=take;
      reversalLines.push({...line,debit:take,credit:0});
    }
  }
  if(cashLeft||arLeft)throw new Error("Alokasi jurnal tidak cocok dengan bulan yang dipilih. Koreksi dihentikan.");
  const journalDebit=originalLines.reduce((sum,line)=>sum+safeNumber(line.debit),0);
  const journalCredit=originalLines.reduce((sum,line)=>sum+safeNumber(line.credit),0);
  if(journalDebit!==journalCredit)throw new Error("Jurnal pembayaran tidak seimbang setelah simulasi koreksi.");
  const reversalDebit=reversalLines.reduce((sum,line)=>sum+safeNumber(line.debit),0);
  const reversalCredit=reversalLines.reduce((sum,line)=>sum+safeNumber(line.credit),0);
  if(reversalDebit!==reversalCredit||!reversalLines.length)throw new Error("Jurnal pembalikan tidak seimbang.");

  const [txId,tx]=txMatches[0];
  const summaryPath="financeSummaryByMonth/"+paymentPeriod;
  const summary=await read(summaryPath);
  const stamp=Date.now(),updates={};
  const paidAfter=safeNumber(bill.paidAmount)-applied;
  const remaining=Math.max(0,safeNumber(bill.amount)-paidAfter);
  updates["bills/"+billPeriod+"/"+householdId+"/"+category]={
    ...bill,paidAmount:paidAfter,remaining,
    status:remaining===0?"paid":paidAfter>0?"partial":"unpaid",updatedAt:stamp
  };
  updates["arrearsLedger/"+householdId+"/"+billPeriod+"/"+category]=remaining;
  updates["transactionsByMonth/"+paymentPeriod+"/"+txId+"/status"]="reversed";
  updates["transactionsByMonth/"+paymentPeriod+"/"+txId+"/reversedAt"]=stamp;
  updates["transactionsByMonth/"+paymentPeriod+"/"+txId+"/reversalReason"]=String(reason).trim().slice(0,180);

  const balance=balances||{};
  const balanceCash=Number(balance.balance),balanceIncome=Number(balance.income);
  if(!Number.isSafeInteger(balanceCash)||!Number.isSafeInteger(balanceIncome)||balanceCash<cash||balanceIncome<cash){
    throw new Error("Saldo atau total penerimaan kategori tidak cukup untuk pembalikan. Perlu rekonsiliasi manual.");
  }
  updates["category_balances/"+category]={
    ...balance,balance:balanceCash-cash,income:balanceIncome-cash,updatedAt:stamp
  };

  if(!summary)throw new Error("Ringkasan keuangan bulan transaksi tidak ditemukan. Koreksi dihentikan.");
  const next={...summary,byCategory:{...(summary.byCategory||{})},incomeItems:{...(summary.incomeItems||{})},applied:{...(summary.applied||{})}};
  const incomeItem=next.incomeItems[txId];
  const categorySummary=next.byCategory[category];
  if(!incomeItem||!Number.isSafeInteger(Number(incomeItem.amount))||Number(incomeItem.amount)!==Number(tx.amount)||!categorySummary||
     !Number.isSafeInteger(Number(categorySummary.income))||!Number.isSafeInteger(Number(next.income))||
     Number(categorySummary.income)<Number(incomeItem.amount)||Number(next.income)<Number(incomeItem.amount)){
    throw new Error("Ringkasan penerimaan tidak cocok dengan transaksi sumber. Koreksi dihentikan.");
  }
  const recognized=safeNumber(incomeItem.amount);
  next.income=Number(next.income)-recognized;
  next.byCategory[category]={...categorySummary,income:Number(categorySummary.income)-recognized};
  delete next.incomeItems[txId];
  delete next.applied[txId];
  next.updatedAt=stamp;
  updates[summaryPath]=next;

  // Recalculate household arrears summary in the same atomic multi-location write.
  const arrearsLedger=arrears||{};
  const revisedLedger={...(arrearsLedger[billPeriod]||{}),[category]:remaining,updatedAt:stamp};
  const arrearsSummary={kas:0,air:0,sampah:0,total:0,periodCount:0,updatedAt:stamp};
  for(const [period,row] of Object.entries(arrearsLedger)){
    if(!validPeriod(period))continue;
    const values=period===billPeriod?revisedLedger:row||{};
    let hasDue=false;
    for(const cat of ["kas","air","sampah"]){
      const amount=safeNumber(values?.[cat]);arrearsSummary[cat]+=amount;if(amount>0)hasDue=true;
    }
    if(hasDue)arrearsSummary.periodCount++;
  }
  arrearsSummary.total=arrearsSummary.kas+arrearsSummary.air+arrearsSummary.sampah;
  updates["arrearsSummary/"+householdId]=arrearsSummary;

  // Keep the source journal immutable; the separate reversal journal records the correction.
  const reversalId="payment_reversal_"+paymentId+"_"+category+"_"+billPeriod.replace("-","");
  updates["journal_entries/"+reversalId]={
    ...journal,id:reversalId,sourceId:reversalId,sourceType:"payment_reversal",
    description:"Koreksi "+labels[category]+" "+monthText+" · "+String(reason).trim().slice(0,100),
    date:new Date(stamp).toISOString().slice(0,10),period:new Date(stamp).toISOString().slice(0,7),
    createdAt:stamp,lines:reversalLines,totals:{debit:reversalDebit,credit:reversalCredit}
  };

  const revisedItems=(payment.items||[]).map((entry,i)=>i===index?{
    ...entry,correction:{cancelled:true,reason:String(reason).trim().slice(0,180),recordedBy:recordedBy||null,createdAt:stamp}
  }:entry);
  // Remove the now-cancelled month from the lookup index in the same atomic write.
  updates["payment_lookup/"+householdId+"/"+billPeriod+"/"+category+"/"+paymentId]=null;
  updates["paymentsByMonth/"+paymentPeriod+"/"+paymentId]={
    ...payment,items:revisedItems,
    cashReceived:Math.max(0,(Number(payment.cashReceived)||0)-cash),
    appliedToBills:Math.max(0,(Number(payment.appliedToBills)||0)-applied),
    status:"partially_corrected",updatedAt:stamp
  };
  const audit=push(ref(db,"audit_logs"));
  updates["audit_logs/"+audit.key]={
    type:"payment_single_month_corrected",paymentId,householdId,category,billPeriod,
    amount:applied,reason:String(reason).trim().slice(0,180),recordedBy:recordedBy||null,
    createdAt:stamp,originalRetained:true,otherMonthsRetained:true
  };

  await writeAndVerify(updates,[
    "bills/"+billPeriod+"/"+householdId+"/"+category,
    "arrearsSummary/"+householdId,
    "category_balances/"+category,
    "financeSummaryByMonth/"+paymentPeriod,
    "transactionsByMonth/"+paymentPeriod+"/"+txId,
    "paymentsByMonth/"+paymentPeriod+"/"+paymentId,
    "journal_entries/"+reversalId
  ]);
  await refreshPublicSnapshotSafely();
}
