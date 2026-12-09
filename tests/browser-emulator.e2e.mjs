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
  } catch {
    res.writeHead(404); res.end("Not found");
  }
});

let browser;
try {
  await new Promise(resolve => server.listen(4173, "127.0.0.1", resolve));
  const signup = await fetch("http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({email:"browser-test@example.invalid",password:"BrowserTest123!",returnSecureToken:true})
  });
  const signupBody = await signup.json();
  if (!signup.ok) throw new Error("Emulator test account creation failed: " + JSON.stringify(signupBody));

  browser = await chromium.launch({ headless:true });
  const page = await browser.newPage();
  const pageErrors = [];
  const firebaseErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("console", message => {
    if (message.type() === "error" && /firebase|permission|database|auth/i.test(message.text())) firebaseErrors.push(message.text());
  });

  await page.goto("http://127.0.0.1:4173/?emulator=1", { waitUntil:"domcontentloaded" });
  await page.locator("#firebaseStatus.is-online").waitFor({ timeout:15000 });
  await page.locator("#pageContent").getByText("Dashboard Keuangan Perum Puri Papahan").waitFor({timeout:15000});

  await page.locator('[data-page="publicBills"]').click();
  await page.locator("#pageContent").getByRole("heading", {name:"Daftar Tunggakan"}).waitFor({timeout:10000});

  await page.locator('[data-page="dashboard"]').click();
  await page.locator("#loginOpenBtn").click();
  await page.locator("#loginEmail").fill("browser-test@example.invalid");
  await page.locator("#loginPassword").fill("BrowserTest123!");
  await page.locator('#loginForm button[type="submit"]').click();
  await page.locator("#logoutBtn:not(.hidden)").waitFor({timeout:15000});
  await page.locator("#pageTitle").filter({hasText:"Dashboard"}).waitFor({timeout:15000});

  const pages = [
    ["payments","Pembayaran"],
    ["monthlyReport","Rekap Pembayaran Bulanan"],
    ["households","Rumah & Warga"],
    ["waterMeters","Meteran Air"],
    ["expenses","Pengeluaran"],
    ["transactions","Semua Transaksi"],
    ["reports","Laporan"],
    ["masterData","Master Data"],
    ["settings","Pengaturan"],
    ["openingMigration","Migrasi Pembukuan"],
    ["whatsapp","WhatsApp Tagihan"]
  ];
  const failures = [];
  for (const [key,title] of pages) {
    const navItem = page.locator('[data-page="' + key + '"]');
    const navGroup = navItem.locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' nav-group ')]");
    const groupHeading = navGroup.locator(".nav-group-title");
    if (await groupHeading.getAttribute("aria-expanded") === "false") {
      await groupHeading.click();
    }
    await navItem.click();
    await page.locator("#pageTitle").filter({hasText:title}).waitFor({timeout:10000}).catch(async () => {
      failures.push(key + ": title did not become " + title);
    });
    await page.waitForTimeout(250);
    const text = await page.locator("#pageContent").innerText();
    if (/Cannot read properties|is not a function|Uncaught|ReferenceError/i.test(text)) failures.push(key + ": visible runtime error");
  }

  if (pageErrors.length) failures.push("uncaught page errors: " + pageErrors.join(" | "));
  if (firebaseErrors.length) failures.push("Firebase console errors: " + firebaseErrors.join(" | "));
  console.log(JSON.stringify({
    result: failures.length ? "failed" : "passed",
    guestDashboard: "passed",
    publicArrears: "passed",
    emulatorLogin: "passed",
    adminPages: pages.map(x=>x[0]),
    failures
  }, null, 2));
  if (failures.length) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
