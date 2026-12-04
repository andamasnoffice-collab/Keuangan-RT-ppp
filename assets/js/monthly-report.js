import { getHouseholds, getMonthBills } from "./data.js?v=20261204-monthly-payment-report";

const labels={kas:"Kas RT",air:"Air",sampah:"Sampah"};
const money=n=>"Rp "+new Intl.NumberFormat("id-ID",{maximumFractionDigits:0}).format(Number(n)||0);
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const currentPeriod=()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0");};
const monthName=p=>{const [y,m]=p.split("-").map(Number);return new Intl.DateTimeFormat("id-ID",{month:"long",year:"numeric"}).format(new Date(y,m-1,1));};

export async function renderMonthlyPaymentReport(container){
  container.innerHTML='<div class="panel">Memuat rekap pembayaran…</div>';
  const [households,bills]=await Promise.all([getHouseholds(),getMonthBills(currentPeriod())]);
  const homes=Object.entries(households||{}).filter(([,h])=>h&&h.status!=="empty"&&h.status!=="inactive").sort((a,b)=>String(a[1].block||"").localeCompare(String(b[1].block||""),"id",{numeric:true,sensitivity:"base"}));
  const initial=currentPeriod();
  container.innerHTML=`
    <div class="panel monthly-payment-report">
      <div class="section-head" style="margin-top:0"><div><h3>Rekap pembayaran bulanan</h3><small class="muted">Pilih bulan untuk melihat status pembayaran setiap rumah.</small></div></div>
      <div class="form-grid">
        <label class="field">Bulan rekap<input id="monthlyReportPeriod" type="month" value="${initial}"></label>
        <label class="field">Tampilkan status<select id="monthlyReportFilter"><option value="all">Semua rumah</option><option value="unpaid">Belum lunas / belum ditagihkan</option><option value="paid">Sudah lunas semua kategori aktif</option></select></label>
      </div>
      <div id="monthlyReportSummary" class="stats"></div>
      <div id="monthlyReportTable" class="table-wrap"><div class="empty">Memuat data…</div></div>
    </div>`;
  const periodInput=container.querySelector("#monthlyReportPeriod"),filter=container.querySelector("#monthlyReportFilter"),summary=container.querySelector("#monthlyReportSummary"),table=container.querySelector("#monthlyReportTable");
  async function refresh(){
    const period=periodInput.value;
    if(!/^\\d{4}-(0[1-9]|1[0-2])$/.test(period)){table.innerHTML='<div class="muted-note">Pilih bulan yang valid.</div>';return;}
    table.innerHTML='<div class="empty">Mengambil data tagihan dari Firebase…</div>';
    try{
      const monthBills=period===initial?bills:await getMonthBills(period);
      const rows=homes.map(([id,h])=>{
        const bill=monthBills?.[id]||{};
        const cats={};
        for(const cat of ["kas","air","sampah"]){
          if(h.billingEnabled?.[cat]===false){cats[cat]={state:"off",amount:0,remaining:0};continue;}
          const item=bill[cat];
          if(!item){cats[cat]={state:"missing",amount:0,remaining:0};continue;}
          const amount=Math.max(0,Number(item.amount)||0);
          const remaining=Math.max(0,Number(item.remaining??(amount-(Number(item.paidAmount)||0)))||0);
          cats[cat]={state:item.waived||item.status==="waived"?"waived":remaining<=0?"paid":Number(item.paidAmount)>0?"partial":"unpaid",amount,remaining,paid:Math.max(0,Number(item.paidAmount)||0)};
        }
        const active=Object.values(cats).filter(x=>x.state!=="off");
        const fullyPaid=active.length>0&&active.every(x=>["paid","waived"].includes(x.state));
        const hasUnpaid=active.some(x=>["unpaid","partial","missing"].includes(x.state));
        return {id,house:h,cats,fullyPaid,hasUnpaid,totalDue:active.reduce((s,x)=>s+x.remaining,0)};
      });
      const chosen=rows.filter(row=>filter.value==="all"||(filter.value==="paid"?row.fullyPaid:!row.fullyPaid));
      const counts={paid:rows.filter(x=>x.fullyPaid).length,unpaid:rows.filter(x=>!x.fullyPaid).length,kas:0,air:0,sampah:0};
      for(const row of rows)for(const cat of ["kas","air","sampah"])if(["unpaid","partial","missing"].includes(row.cats[cat].state))counts[cat]++;
      summary.innerHTML=`
        <div class="stat"><div class="label">Rumah aktif</div><div class="value">${rows.length}</div></div>
        <div class="stat"><div class="label">Lunas semua kategori aktif</div><div class="value">${counts.paid}</div></div>
        <div class="stat"><div class="label">Belum lunas</div><div class="value">${counts.unpaid}</div></div>
        <div class="stat"><div class="label">Belum lunas Kas / Air / Sampah</div><div class="value">${counts.kas} / ${counts.air} / ${counts.sampah}</div></div>`;
      const stateLabel={off:"Tidak ditagihkan",missing:"Tagihan belum dibuat",unpaid:"Belum membayar",partial:"Bayar sebagian",paid:"Lunas",waived:"Diputihkan"};
      const cell=cat=>row=>{
        const item=row.cats[cat],label=stateLabel[item.state];
        const amount=item.state==="off"||item.state==="missing"?"—":item.remaining>0?money(item.remaining):label;
        return `<td><span class="monthly-status is-${item.state}">${esc(label)}</span>${item.remaining>0?`<small class="monthly-due">Sisa ${money(item.remaining)}</small>`:item.paid>0?`<small class="monthly-due">Dibayar ${money(item.paid)}</small>`:""}</td>`;
      };
      table.innerHTML=`
        <div class="section-head"><h4>Daftar status · ${esc(monthName(period))}</h4><small class="muted">${chosen.length} rumah ditampilkan</small></div>
        <table><thead><tr><th>Blok / Rumah</th><th>Nama kepala keluarga</th><th>Kas RT</th><th>Air</th><th>Sampah</th><th>Total sisa</th></tr></thead>
        <tbody>${chosen.map(row=>`<tr><td><b>${esc(row.house.block||row.house.address||"-")}</b></td><td>${esc(row.house.headName||"-")}</td>${cell("kas")(row)}${cell("air")(row)}${cell("sampah")(row)}<td><b>${money(row.totalDue)}</b></td></tr>`).join("")||'<tr><td colspan="6" class="empty">Tidak ada rumah untuk filter ini.</td></tr>'}</tbody></table>`;
    }catch(error){table.innerHTML=`<div class="muted-note">Gagal memuat rekap: ${esc(error.message)}</div>`;}
  }
  periodInput.addEventListener("change",refresh);filter.addEventListener("change",refresh);await refresh();
}
