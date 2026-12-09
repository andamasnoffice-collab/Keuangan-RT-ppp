import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mime = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8", ".json":"application/json; charset=utf-8", ".svg":"image/svg+xml" };
const server = http.createServer(async (req,res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    const target = path.resolve(root, "." + (pathname === "/" ? "/index.html" : pathname));
    if (!target.startsWith(root + path.sep) && target !== path.join(root,"index.html")) throw new Error("Invalid path");
    const body = await readFile(target);
    res.writeHead(200, { "content-type": mime[path.extname(target)] || "application/octet-stream", "cache-control":"no-store" });
    res.end(body);
  } catch { res.writeHead(404); res.end("Not found"); }
});

const period = new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Jakarta", year:"numeric", month:"2-digit" }).format(new Date()).slice(0,7);
const householdId = "e2e_household_01";
const email = "browser-flow@example.invalid";
const password = "BrowserFlow123!";
const dbUrl = "http://127.0.0.1:9000";
let browser;
const failures = [];
let idToken = "";
const checks = {};
async function request(path, method="GET", body) {
  const response = await fetch(dbUrl + "/" + path + ".json?auth=" + encodeURIComponent(idToken), {
    method, headers:{"content-type":"application/json"}, ...(body === undefined ? {} : {body:JSON.stringify(body)})
  });
  const text = await response.text();
  if (!response.ok) throw new Error("RTDB " + method + " " + path + " failed: " + response.status + " " + text);
  return text ? JSON.parse(text) : null;
}
try {
  await new Promise(resolve => server.listen(4173, "127.0.0.1", resolve));
  const signup = await fetch("http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({email,password,returnSecureToken:true})
  });
  const signupBody = await signup.json();
  if (!signup.ok) throw new Error("Emulator account creation failed: " + JSON.stringify(signupBody));
  idToken = signupBody.idToken;
  const seed = {
    settings: { kasMonthly:30000, sampahMonthly:15000, waterAdmin:5000, waterPerM3:2500, goLivePeriod:period, waterSanction:{enabled:false,unpaidMonths:3,missingMeterMonths:2,mode:"highest_usage",fixedAmount:0} },
    households: { [householdId]: { id:householdId, block:"E2E-01", address:"Rumah Uji Emulator", headName:"Warga Uji", status:"active", billingEnabled:{kas:true,air:true,sampah:true}, initialWaterMeter:0, currentWaterMeter:0, billingStartPeriod:period, createdAt:Date.now() } }
  };
  await request("", "PATCH", seed);

  browser = await chromium.launch({ headless:true });
  const context = await browser.newContext({ timezoneId:"Asia/Jakarta" });
  const page = await context.newPage();
  const pageErrors = [], firebaseErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("console", message => {
    if (message.type()==="error" && /firebase|permission|database|auth/i.test(message.text())) firebaseErrors.push(message.text());
  });
  page.on("dialog", async dialog => {
    if (dialog.type()==="prompt") {
      const answer = dialog.message().toLowerCase().includes("alasan") ? "Koreksi uji transaksi emulator" : password;
      await dialog.accept(answer);
    } else await dialog.accept();
  });

  await page.goto("http://127.0.0.1:4173/?emulator=1", {waitUntil:"domcontentloaded"});
  await page.locator("#firebaseStatus.is-online").waitFor({timeout:15000});
  await page.locator("#loginOpenBtn").click();
  await page.locator("#loginEmail").fill(email);
  await page.locator("#loginPassword").fill(password);
  await page.locator('#loginForm button[type="submit"]').click();
  await page.locator("#logoutBtn:not(.hidden)").waitFor({timeout:15000});
  checks.login = "passed";

  await page.locator("#createMonthlyBillsBtn").waitFor({timeout:10000});
  // The dashboard inserts the button before its async billing-run read finishes and before the click handler is attached.
  await page.waitForFunction(() => { const button=document.querySelector("#createMonthlyBillsBtn"); return button && button.dataset.ready === "true" && !button.disabled; }, null, {timeout:15000});
  const appHouseholdsBeforeBilling = await page.evaluate(async () => {
    const module = await import("/assets/js/data.js");
    return await module.getHouseholds();
  });
  const billingDialog = page.waitForEvent("dialog", { timeout: 5000 });
  await page.locator("#createMonthlyBillsBtn").click();
  const confirmation = await billingDialog;
  if (confirmation.type() !== "confirm") throw new Error("Monthly billing confirmation dialog was not a confirm dialog.");
  await page.waitForFunction(() => {
    const button=document.querySelector("#createMonthlyBillsBtn");
    return button && ["completed","failed","cancelled"].includes(button.dataset.actionState);
  }, null, {timeout:20000});
  const actionState = await page.locator("#createMonthlyBillsBtn").getAttribute("data-action-state");
  const actionError = await page.locator("#createMonthlyBillsBtn").getAttribute("data-action-error");
  if(actionState!=="completed") {
    const [runState,toast] = await Promise.all([request("billing_runs/"+period),page.locator("#toast").innerText().catch(()=>"")]);
    throw new Error("Monthly billing action did not complete. actionState="+actionState+" actionError="+actionError+" billingRun="+JSON.stringify(runState)+" appHouseholds="+JSON.stringify(appHouseholdsBeforeBilling)+" toast="+toast);
  }
  await page.waitForFunction(async ({p,t}) => {
    const r=await fetch("http://127.0.0.1:9000/billing_runs/"+p+"/status.json?auth="+encodeURIComponent(t));
    return r.ok && (await r.json())==="completed";
  }, {p:period,t:idToken}, {timeout:15000});
  const [initialBills, billingRunState, billingStatusState] = await Promise.all([request("bills/"+period+"/"+householdId), request("billing_runs/"+period), request("billing_runs/"+period+"/status")]);
  if (initialBills?.kas?.amount!==30000 || initialBills?.sampah?.amount!==15000 || initialBills?.air?.amount!==5000) { const [settings, homes, toast] = await Promise.all([request("settings"), request("households/"+householdId), page.locator("#toast").innerText().catch(()=>"")]); throw new Error("Monthly bill amounts did not match seeded test rates. Actual bills="+JSON.stringify(initialBills)+" billingRun="+JSON.stringify(billingRunState)+" billingStatus="+JSON.stringify(billingStatusState)+" settings="+JSON.stringify(settings)+" household="+JSON.stringify(homes)+" toast="+toast); }
  checks.monthlyBilling = "passed";

  await page.locator('[data-page="payments"]').click();
  await page.locator("#payHouse").selectOption(householdId);
  await page.locator('.payment-category[data-category="kas"] .fixed-month-check').first().waitFor({timeout:10000});
  await page.locator('.payment-category[data-category="kas"] .fixed-month-check').first().check();
  await page.locator('.payment-category[data-category="sampah"] .fixed-month-check').first().check();
  await page.locator(".air-payment-amount").fill("10000");
  await page.locator("#savePayment").click();
  await page.waitForFunction(async ({p,h,t}) => {
    const [pay,dep]=await Promise.all([
      fetch("http://127.0.0.1:9000/paymentsByMonth/"+p+".json?auth="+encodeURIComponent(t)),
      fetch("http://127.0.0.1:9000/deposits/"+h+"/air.json?auth="+encodeURIComponent(t))
    ]);
    const payments=await pay.json(), deposit=await dep.json();
    return !!payments && Object.keys(payments).length===1 && Number(deposit)===5000;
  }, {p:period,h:householdId,t:idToken}, {timeout:15000});
  const paymentRows = await request("paymentsByMonth/"+period);
  const payment = Object.values(paymentRows)[0];
  if (payment.cashReceived!==55000 || payment.appliedToBills!==50000 || payment.surplusDeposit!==5000) throw new Error("Payment totals or Air surplus allocation are incorrect.");
  checks.paymentAndAirDeposit = "passed";

  await page.locator('[data-page="expenses"]').click();
  await page.locator("#expenseForm").waitFor({timeout:10000});
  await page.locator('#expenseForm [name="category"]').selectOption("air");
  await page.locator('#expenseForm [name="amount"]').fill("2000");
  await page.locator('#expenseForm [name="date"]').fill(period+"-08");
  await page.locator('#expenseForm [name="description"]').fill("Uji pengeluaran Air");
  await page.locator('#expenseForm [name="proof"]').fill("E2E-RECEIPT-001");
  await page.locator('#expenseForm button[type="submit"]').click();
  await page.waitForFunction(async ({p,t}) => {
    const r=await fetch("http://127.0.0.1:9000/expensesByMonth/"+p+".json?auth="+encodeURIComponent(t));
    const rows=await r.json();
    return !!rows && Object.keys(rows).length===1;
  }, {p:period,t:idToken}, {timeout:15000});
  const airBalance = await request("category_balances/air");
  const depositAfterExpense = await request("deposits/"+householdId+"/air");
  if (Number(airBalance?.balance)!==8000 || Number(depositAfterExpense)!==5000) throw new Error("Expense changed the Air deposit liability or produced an unexpected cash balance.");
  checks.expenseAndRestrictedDeposit = "passed";

  await page.locator('[data-page="payments"]').click();
  await page.locator("#payHouse").selectOption(householdId);
  await page.locator('.payment-category[data-category="kas"] [data-edit-category="kas"]').click();
  await page.locator('.payment-category[data-category="kas"] [data-save-category="kas"]').waitFor({state:"visible",timeout:10000});
  await page.locator('.payment-category[data-category="kas"] .fixed-month-check:checked').first().uncheck();
  await page.locator('.payment-category[data-category="kas"] [data-save-category="kas"]').click();
  await page.waitForFunction(async ({p,h,t}) => {
    const r=await fetch("http://127.0.0.1:9000/bills/"+p+"/"+h+"/kas.json?auth="+encodeURIComponent(t));
    const bill=await r.json();
    return bill && Number(bill.remaining)===30000 && bill.status==="unpaid";
  }, {p:period,h:householdId,t:idToken}, {timeout:15000});
  const correctedBalance = await request("category_balances/kas");
  if (Number(correctedBalance?.balance)!==0) throw new Error("Cash balance was not reversed with the Kas payment correction.");
  checks.paymentCorrection = "passed";

  if (pageErrors.length) failures.push("Uncaught page errors: "+pageErrors.join(" | "));
  if (firebaseErrors.length) failures.push("Firebase console errors: "+firebaseErrors.join(" | "));
  console.log(JSON.stringify({result:failures.length?"failed":"passed",period,checks,failures},null,2));
  if (failures.length) process.exitCode=1;
} catch(error) {
  console.error(JSON.stringify({result:"failed",period,checks,error:error.stack||String(error)},null,2));
  process.exitCode=1;
} finally {
  if (browser) await browser.close();
  await new Promise(resolve=>server.close(resolve));
}
