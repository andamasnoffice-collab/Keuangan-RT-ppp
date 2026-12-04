import { ref, update, push, runTransaction } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-database.js";
import { db } from "./firebase.js";
import { read, writeAndVerify, refreshPublicSnapshotSafely } from "./data.js?v=20261204-payment-correction";
const cats=["kas","sampah"],labels={kas:"Kas RT",sampah:"Sampah"};
const money=n=>"Rp "+new Intl.NumberFormat("id-ID").format(Number(n)||0);
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const month=()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0");};
const valid=p=>/^\d{4}-(0[1-9]|1[0-2])$/.test(p);
function invertJournal(entry,id,stamp,reason){
  if(!entry||!Array.isArray(entry.lines))return null;
  return {...entry,id,sourceId:id,sourceType:"payment_reversal",description:"Pembalikan pembayaran: "+String(reason).slice(0,100),date:new Date(stamp).toISOString().slice(0,10),period:new Date(stamp).toISOString().slice(0,7),createdAt:stamp,lines:entry.lines.map(line=>({...line,debit:Number(line.credit)||0,credit:Number(line.debit)||0}))};
}
export async function renderFixedPaymentCorrections(container,{toast,currentUser}){
  const wrap=document.createElement("section");wrap.className="panel payment-correction-panel";
  wrap.innerHTML='<div class="section-head"><div><h3>Koreksi pembayaran Kas RT & Sampah</h3><small class="muted">Pembatalan tercatat sebagai riwayat. Setelah dibatalkan, masukkan kembali pembayaran yang benar.</small></div></div><div class="form-grid"><label class="field">Bulan transaksi<input type="month" id="correctionPeriod" value="'+month()+'"></label></div><div id="correctionRows" class="table-wrap"><div class="empty">Memuat transaksi…</div></div>';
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
        const items=Array.isArray(row.items)?row.items:[];
        const onlyFixed=items.length>0&&items.every(x=>cats.includes(x.cat||x.category))&&items.every(x=>!x.advance);
        const fixed=items.filter(x=>cats.includes(x.cat||x.category));
        const desc=fixed.map(x=>labels[x.cat||x.category]+" · "+(x.period||p)).join(", ");
        const house=homes?.[row.householdId]||{};
        const canCancel=onlyFixed&&!row.cancelled&&!row.correction?.cancelled;
        const blocked=!onlyFixed&&!row.cancelled;
        const reasonId="reason_"+id;
        return '<tr><td>'+esc(row.date||"-")+'</td><td>'+esc(house.block||row.householdLabel||"-")+'<small class="monthly-due">'+esc(house.headName||"")+'</small></td><td>'+esc(desc||"Tidak ada rincian Kas/Sampah")+'</td><td>'+money(row.cashReceived)+'</td><td>'+(row.cancelled||row.correction?.cancelled?'<span class="monthly-status is-off">Dibatalkan</span>':blocked?'<span class="monthly-status is-partial">Campuran / di muka · perlu pemeriksaan manual</span>':'<span class="monthly-status is-paid">Aktif</span>')+'</td><td>'+(canCancel?'<label class="field"><input id="'+reasonId+'" maxlength="180" placeholder="Alasan koreksi" aria-label="Alasan koreksi"></label><button class="btn danger small" data-cancel="'+esc(id)+'">Batalkan & koreksi</button>':"—")+'</td></tr>';
      }).join("")||'<tr><td colspan="6" class="empty">Belum ada transaksi pada bulan ini.</td></tr>')+'</tbody></table>';
      rowsEl.querySelectorAll("[data-cancel]").forEach(button=>button.addEventListener("click",async()=>{
        const paymentId=button.dataset.cancel,reason=wrap.querySelector("#reason_"+CSS.escape(paymentId))?.value.trim();
        if(!reason){toast("Alasan koreksi wajib diisi.");return;}
        if(!confirm("Batalkan transaksi Kas/Sampah ini? Saldo dan tagihan akan dikembalikan. Transaksi asli tetap tersimpan."))return;
        button.disabled=true;button.textContent="Memproses…";
        try{await cancelFixedPayment(p,paymentId,reason,currentUser?.uid);toast("Pembayaran Kas/Sampah dibatalkan dan pembukuan diperbarui. Silakan catat ulang data yang benar.");await refresh();}
        catch(error){toast("Koreksi gagal: "+error.message);button.disabled=false;button.textContent="Batalkan & koreksi";}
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
  if(payment.cancelled||payment.correction?.cancelled)throw new Error("Transaksi sudah dibatalkan.");
  const items=Array.isArray(payment.items)?payment.items:[];
  if(!items.length||!items.every(x=>cats.includes(x.cat||x.category))||items.some(x=>x.advance))throw new Error("Hanya transaksi yang seluruh rinciannya Kas RT/Sampah tanpa pembayaran di muka yang dapat dikoreksi di sini.");
  const householdId=payment.householdId;if(!householdId)throw new Error("Rumah asal transaksi tidak ditemukan.");
  const stamp=Date.now(),updates={},txRows=Object.entries(transactions||{}).filter(([,x])=>x?.type==="payment"&&x?.referenceId===paymentId);
  if(!txRows.length)throw new Error("Rincian transaksi tidak ditemukan. Pembatalan dihentikan untuk melindungi pembukuan.");
  const categoryTotals={kas:0,sampah:0},summaryTotals={kas:0,sampah:0};
  for(const item of items){
    const cat=item.cat||item.category,amount=Math.max(0,Number(item.applied??item.cash)||0),billPeriod=item.period;
    if(!valid(billPeriod)||amount<=0)throw new Error("Rincian bulan atau nominal pembayaran tidak valid.");
    const [bill,advance]=await Promise.all([read("bills/"+billPeriod+"/"+householdId+"/"+cat),read("fixed_advance_payments/"+householdId+"/"+billPeriod+"/"+cat)]);
    if(item.advance||advance?.paymentId===paymentId)throw new Error("Pembayaran di muka tidak dapat dibatalkan melalui koreksi biasa.");
    if(!bill)throw new Error("Tagihan asal tidak ditemukan untuk "+labels[cat]+" "+billPeriod+".");
    if(Number(bill.paidAmount||0)<amount)throw new Error("Nominal yang sudah tercatat pada tagihan berubah. Pembatalan dihentikan.");
    const paid=Math.max(0,(Number(bill.paidAmount)||0)-amount),remaining=Math.max(0,(Number(bill.amount)||0)-paid);
    updates["bills/"+billPeriod+"/"+householdId+"/"+cat]={...bill,paidAmount:paid,remaining,status:remaining===0?"paid":paid>0?"partial":"unpaid",updatedAt:stamp};
    updates["arrearsLedger/"+householdId+"/"+billPeriod+"/"+cat]=remaining;
    categoryTotals[cat]+=Number(item.cash??item.applied)||0;
  }
  for(const [txId,tx] of txRows){
    const cat=tx.category;if(!cats.includes(cat))throw new Error("Transaksi memuat kategori di luar Kas/Sampah.");
    const amount=Math.max(0,Number(tx.amount)||0);
    summaryTotals[cat]+=amount;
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
  if(journal?.lines){
    updates["journal_entries/payment_"+paymentId]=null;
    const reversal=invertJournal(journal,"payment_reversal_"+paymentId,stamp,reason);
    if(reversal)updates["journal_entries/"+reversal.id]=reversal;
  }
  updates["paymentsByMonth/"+period+"/"+paymentId]={...payment,cancelled:true,status:"cancelled",correction:{cancelled:true,reason,recordedBy:recordedBy||null,createdAt:stamp},updatedAt:stamp};
  const audit=push(ref(db,"audit_logs"));
  updates["audit_logs/"+audit.key]={type:"payment_cancelled_for_correction",paymentId,householdId,period,categories:cats,reason,recordedBy:recordedBy||null,createdAt:stamp,originalRetained:true};
  await writeAndVerify(updates,["paymentsByMonth/"+period+"/"+paymentId]);
  const affected=[...new Set(items.map(x=>x.period))];
  const fresh=await read("arrearsLedger/"+householdId)||{};
  for(const p of affected)for(const cat of cats)await (async()=>{const amount=Math.max(0,Number(fresh?.[p]?.[cat])||0);const path="arrearsLedger/"+householdId+"/"+p+"/"+cat;const bill=await read("bills/"+p+"/"+householdId+"/"+cat);if(bill)await writeAndVerify({[path]:amount},[path]);})();
  await refreshPublicSnapshotSafely();
}
