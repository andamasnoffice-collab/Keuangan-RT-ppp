import { ref, push } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-database.js";
import { db } from "./firebase.js";
import { read, writeAndVerify, refreshPublicSnapshotSafely } from "./data.js?v=20261204-payment-correction2";
const cats=["kas","sampah"],labels={kas:"Kas RT",sampah:"Sampah"};
const money=n=>"Rp "+new Intl.NumberFormat("id-ID").format(Number(n)||0);
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const month=()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0");};
const valid=p=>/^\d{4}-(0[1-9]|1[0-2])$/.test(p);
function reverseLines(entry,id,stamp,reason,selectedCats){
  if(!entry||!Array.isArray(entry.lines))return null;
  const lines=entry.lines.filter(line=>selectedCats.includes(line.category));
  if(!lines.length)return null;
  const reversed=lines.map(line=>({...line,debit:Number(line.credit)||0,credit:Number(line.debit)||0}));
  const debit=reversed.reduce((n,x)=>n+x.debit,0),credit=reversed.reduce((n,x)=>n+x.credit,0);
  if(debit!==credit)throw new Error("Jurnal koreksi tidak seimbang. Pembatalan dihentikan.");
  return {...entry,id,sourceId:id,sourceType:"payment_reversal",description:"Pembalikan Kas/Sampah: "+String(reason).slice(0,100),date:new Date(stamp).toISOString().slice(0,10),period:new Date(stamp).toISOString().slice(0,7),createdAt:stamp,lines:reversed,totals:{debit,credit}};
}
export async function renderFixedPaymentCorrections(container,{toast,currentUser}){
  const wrap=document.createElement("section");wrap.className="panel payment-correction-panel";
  wrap.innerHTML='<div class="section-head"><div><h3>Koreksi pembayaran Kas RT & Sampah</h3><small class="muted">Bagian Kas/Sampah dibatalkan dan dicatat sebagai riwayat. Jika satu transaksi juga memuat Air, pembayaran Air tetap aktif.</small></div></div><div class="form-grid"><label class="field">Bulan transaksi<input type="month" id="correctionPeriod" value="'+month()+'"></label></div><div id="correctionRows" class="table-wrap"><div class="empty">Memuat transaksi…</div></div>';
  container.append(wrap);
  const periodInput=wrap.querySelector("#correctionPeriod"),rowsEl=wrap.querySelector("#correctionRows");
  async function refresh(){
    const p=periodInput.value;if(!valid(p)){rowsEl.innerHTML='<div class="muted-note">Bulan tidak valid.</div>';return;}
    rowsEl.innerHTML='<div class="empty">Mengambil transaksi dari Firebase…</div>';
    try{
      const [payments,homes]=await Promise.all([read("paymentsByMonth/"+p),read("households")]);
      const entries=Object.entries(payments||{}).sort((a,b)=>(Number(b[1]?.createdAt)||0)-(Number(a[1]?.createdAt)||0));
      rowsEl.innerHTML='<table><thead><tr><th>Tanggal</th><th>Rumah</th><th>Rincian</th><th>Nominal tunai</th><th>Status</th><th>Aksi</th></tr></thead><tbody>'+
      (entries.map(([id,row])=>{
        const items=Array.isArray(row.items)?row.items:[],fixed=items.filter(x=>cats.includes(x.cat||x.category));
        const hasAir=items.some(x=>(x.cat||x.category)==="air"),hasAdvance=fixed.some(x=>x.advance);
        const corrected=!!row.correction?.fixedCancelled||!!row.cancelled||!!row.correction?.cancelled;
        const canCancel=fixed.length>0&&!hasAdvance&&!corrected;
        const blocked=fixed.length>0&&hasAdvance&&!corrected;
        const desc=items.map(x=>{const cat=x.cat||x.category;return (labels[cat]||"Air")+" · "+(x.period||p)+(x.advance?" (di muka)":"");}).join(", ");
        const house=homes?.[row.householdId]||{},reasonId="reason_"+id;
        const status=corrected?'<span class="monthly-status is-off">Kas/Sampah dikoreksi</span>':blocked?'<span class="monthly-status is-partial">Mengandung uang muka · perlu pemeriksaan manual</span>':fixed.length?'<span class="monthly-status is-paid">Kas/Sampah aktif</span>':'<span class="monthly-status is-off">Tidak ada Kas/Sampah</span>';
        return '<tr><td>'+esc(row.date||"-")+'</td><td>'+esc(house.block||row.householdLabel||"-")+'<small class="monthly-due">'+esc(house.headName||"")+'</small></td><td>'+esc(desc||"Tanpa rincian")+'</td><td>'+money(row.cashReceived)+'</td><td>'+status+(hasAir&&!corrected?'<small class="monthly-due">Air tetap dipertahankan</small>':"")+'</td><td>'+(canCancel?'<label class="field"><input id="'+reasonId+'" maxlength="180" placeholder="Alasan koreksi" aria-label="Alasan koreksi"></label><button class="btn danger small" data-cancel="'+esc(id)+'">Koreksi Kas/Sampah</button>':"—")+'</td></tr>';
      }).join("")||'<tr><td colspan="6" class="empty">Belum ada transaksi pada bulan ini.</td></tr>')+'</tbody></table>';
      rowsEl.querySelectorAll("[data-cancel]").forEach(button=>button.addEventListener("click",async()=>{
        const paymentId=button.dataset.cancel,reason=wrap.querySelector("#reason_"+CSS.escape(paymentId))?.value.trim();
        if(!reason){toast("Alasan koreksi wajib diisi.");return;}
        if(!confirm("Batalkan hanya bagian Kas/Sampah? Jika transaksi memuat Air, bagian Air tetap aktif. Catatan asli tidak dihapus."))return;
        button.disabled=true;button.textContent="Memproses…";
        try{await cancelFixedPayment(p,paymentId,reason,currentUser?.uid);toast("Koreksi Kas/Sampah tersimpan dan diverifikasi di Firebase. Bagian Air tidak diubah.");await refresh();}
        catch(error){toast("Koreksi gagal: "+error.message);button.disabled=false;button.textContent="Koreksi Kas/Sampah";}
      }));
    }catch(error){rowsEl.innerHTML='<div class="muted-note">Gagal memuat transaksi: '+esc(error.message)+'</div>';}
  }
  periodInput.addEventListener("change",refresh);await refresh();
}
async function cancelFixedPayment(period,paymentId,reason,recordedBy){
  if(!db||!valid(period)||!paymentId||paymentId.includes("/"))throw new Error("Transaksi tidak valid.");
  const [payment,transactions,balances,journal,summary]=await Promise.all([
    read("paymentsByMonth/"+period+"/"+paymentId),read("transactionsByMonth/"+period),read("category_balances"),read("journal_entries/payment_"+paymentId),read("financeSummaryByMonth/"+period)
  ]);
  if(!payment)throw new Error("Transaksi tidak ditemukan.");
  if(payment.cancelled||payment.correction?.cancelled||payment.correction?.fixedCancelled)throw new Error("Bagian Kas/Sampah transaksi ini sudah dikoreksi.");
  const items=Array.isArray(payment.items)?payment.items:[],fixed=items.filter(x=>cats.includes(x.cat||x.category));
  if(!fixed.length)throw new Error("Transaksi tidak memiliki rincian Kas/Sampah.");
  if(fixed.some(x=>x.advance))throw new Error("Transaksi Kas/Sampah yang mengandung pembayaran di muka perlu pemeriksaan manual.");
  const householdId=payment.householdId;if(!householdId)throw new Error("Rumah asal transaksi tidak ditemukan.");
  const txRows=Object.entries(transactions||{}).filter(([,x])=>x?.type==="payment"&&x?.referenceId===paymentId&&cats.includes(x.category));
  if(!txRows.length)throw new Error("Rincian transaksi Kas/Sampah tidak ditemukan. Pembatalan dihentikan.");
  const stamp=Date.now(),updates={},categoryTotals={kas:0,sampah:0},summaryTotals={kas:0,sampah:0},affected=new Set();
  for(const item of fixed){
    const cat=item.cat||item.category,amount=Math.max(0,Number(item.applied??item.cash)||0),billPeriod=item.period;
    if(!valid(billPeriod)||amount<=0)throw new Error("Rincian bulan atau nominal pembayaran tidak valid.");
    const [bill,advance]=await Promise.all([read("bills/"+billPeriod+"/"+householdId+"/"+cat),read("fixed_advance_payments/"+householdId+"/"+billPeriod+"/"+cat)]);
    if(advance?.paymentId===paymentId)throw new Error("Pembayaran di muka terdeteksi. Pembatalan dihentikan.");
    if(!bill)throw new Error("Tagihan asal tidak ditemukan untuk "+labels[cat]+" "+billPeriod+".");
    if(Number(bill.paidAmount||0)<amount)throw new Error("Nominal tagihan berubah. Pembatalan dihentikan untuk melindungi saldo.");
    const paid=Math.max(0,(Number(bill.paidAmount)||0)-amount),remaining=Math.max(0,(Number(bill.amount)||0)-paid);
    updates["bills/"+billPeriod+"/"+householdId+"/"+cat]={...bill,paidAmount:paid,remaining,status:remaining===0?"paid":paid>0?"partial":"unpaid",updatedAt:stamp};
    updates["arrearsLedger/"+householdId+"/"+billPeriod+"/"+cat]=remaining;
    categoryTotals[cat]+=Math.max(0,Number(item.cash??item.applied)||0);affected.add(billPeriod);
  }
  for(const [txId,tx] of txRows){
    const cat=tx.category,amount=Math.max(0,Number(tx.amount)||0);summaryTotals[cat]+=amount;
    updates["transactionsByMonth/"+period+"/"+txId+"/status"]="reversed";
    updates["transactionsByMonth/"+period+"/"+txId+"/reversedAt"]=stamp;
    updates["transactionsByMonth/"+period+"/"+txId+"/reversalReason"]=reason;
  }
  for(const cat of cats){
    const balance=balances?.[cat]||{},cash=categoryTotals[cat];
    if(cash>0)updates["category_balances/"+cat]={...balance,balance:(Number(balance.balance)||0)-cash,income:Math.max(0,(Number(balance.income)||0)-summaryTotals[cat]),updatedAt:stamp};
  }
  if(summary){
    const next={...summary,byCategory:{...(summary.byCategory||{})},incomeItems:{...(summary.incomeItems||{})},applied:{...(summary.applied||{})}};
    for(const [txId,tx] of txRows){
      const item=next.incomeItems?.[txId];if(!item)continue;
      const amount=Math.max(0,Number(item.amount)||0),cat=item.category;
      next.income=Math.max(0,(Number(next.income)||0)-amount);
      if(next.byCategory?.[cat])next.byCategory[cat]={...next.byCategory[cat],income:Math.max(0,(Number(next.byCategory[cat].income)||0)-amount)};
      delete next.incomeItems[txId];delete next.applied[txId];
    }
    next.updatedAt=stamp;updates["financeSummaryByMonth/"+period]=next;
  }
  const reversal=reverseLines(journal,"payment_reversal_"+paymentId+"_fixed",stamp,reason,cats);
  if(reversal)updates["journal_entries/"+reversal.id]=reversal;
  const hasAir=items.some(x=>(x.cat||x.category)==="air");
  const correctedPayment={...payment,cashReceived:Math.max(0,(Number(payment.cashReceived)||0)-fixed.reduce((n,x)=>n+(Number(x.cash)||0),0)),appliedToBills:Math.max(0,(Number(payment.appliedToBills)||0)-fixed.reduce((n,x)=>n+(Number(x.applied)||0),0)),correction:{...(payment.correction||{}),fixedCancelled:true,reason,recordedBy:recordedBy||null,createdAt:stamp,airRetained:hasAir},updatedAt:stamp};
  if(!hasAir){correctedPayment.cancelled=true;correctedPayment.status="cancelled";}
  updates["paymentsByMonth/"+period+"/"+paymentId]=correctedPayment;
  const audit=push(ref(db,"audit_logs"));
  updates["audit_logs/"+audit.key]={type:"payment_fixed_categories_cancelled_for_correction",paymentId,householdId,period,categories:cats,reason,recordedBy:recordedBy||null,createdAt:stamp,originalRetained:true,airRetained:hasAir};
  await writeAndVerify(updates,["paymentsByMonth/"+period+"/"+paymentId]);
  const fresh=await read("arrearsLedger/"+householdId)||{};
  for(const p of affected)for(const cat of cats){const path="arrearsLedger/"+householdId+"/"+p+"/"+cat,bill=await read("bills/"+p+"/"+householdId+"/"+cat);if(bill)await writeAndVerify({[path]:Math.max(0,Number(fresh?.[p]?.[cat])||0)},[path]);}
  await refreshPublicSnapshotSafely();
}
