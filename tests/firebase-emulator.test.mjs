import test from "node:test";
import assert from "node:assert/strict";

const projectId = "demo-keuangan-rt-ppp";
const databaseNamespace = projectId + "-default-rtdb";
const authBase = "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1";
const databaseBase = "http://127.0.0.1:9000";
const key = "fake-api-key";

async function signup() {
  const response = await fetch(authBase + "/accounts:signUp?key=" + key, {
    method: "POST",
    headers: {"content-type":"application/json"},
    body: JSON.stringify({email:"emulator-test-" + Date.now() + "@example.invalid",password:"EmulatorPass123!",returnSecureToken:true})
  });
  const body = await response.json();
  assert.equal(response.ok, true, "Auth emulator signup failed: " + JSON.stringify(body));
  assert.ok(body.idToken);
  return body.idToken;
}

function dbUrl(path) {
  const endpoint = path ? "/" + path + ".json" : "/.json";
  return databaseBase + endpoint + "?ns=" + databaseNamespace;
}

test("Realtime Database Rules enforce auth and atomic multi-location writes", async () => {
  const token = await signup();
  const root = "payment_lookup/ci_emulator_checks_" + Date.now();
  const allowedPath = "payment_lookup/test-house/2026-12/kas/test-payment";
  const forbiddenPath = "unruled_test_node/" + Date.now();

  const deniedRead = await fetch(dbUrl(root));
  assert.equal(deniedRead.status, 401, "Unauthenticated read should be denied");

  const allowedWrite = await fetch(dbUrl(allowedPath) + "&auth=" + encodeURIComponent(token), {
    method:"PUT",
    headers:{"content-type":"application/json"},
    body:JSON.stringify("2026-12")
  });
  assert.equal(allowedWrite.ok, true, "Authenticated payment_lookup write should succeed");

  const allowedRead = await fetch(dbUrl(allowedPath) + "&auth=" + encodeURIComponent(token));
  assert.equal(allowedRead.ok, true);
  assert.equal(await allowedRead.json(), "2026-12");

  const mixedUpdate = await fetch(dbUrl("") + "&auth=" + encodeURIComponent(token), {
    method:"PATCH",
    headers:{"content-type":"application/json"},
    body:JSON.stringify({
      [root + "/should_not_commit"]:"partial",
      [forbiddenPath]:"must_be_rejected"
    })
  });
  const mixedBody = await mixedUpdate.text();
  assert.equal(mixedUpdate.status, 401, "A multi-location update containing a forbidden path must fail: " + mixedBody);

  const partial = await fetch(dbUrl(root + "/should_not_commit") + "&auth=" + encodeURIComponent(token));
  assert.equal(partial.status, 200);
  assert.equal(await partial.json(), null, "Rejected multi-location update must not partially write");

  const cleanup = await fetch(dbUrl(root) + "&auth=" + encodeURIComponent(token), {method:"DELETE"});
  assert.equal(cleanup.ok, true);
  const cleanupIndex = await fetch(dbUrl(allowedPath) + "&auth=" + encodeURIComponent(token), {method:"DELETE"});
  assert.equal(cleanupIndex.ok, true);
});


test("master-data full delete is allowed atomically for every application node", async () => {
  const token = await signup();
  const nodes = [
    "households","fixed_advance_payments","bills","payments","paymentsByMonth",
    "payment_lookup","deposits","deposit_ledger","water_readings","expenses",
    "expensesByMonth","transactions","transactionsByMonth","category_balances",
    "whatsapp_notifications","summaries","financeSummaryByMonth","annual_summaries",
    "arrearsLedger","arrearsSummary","billing_runs","water_import_runs","public_views",
    "settings","journal_entries","opening_migrations","opening_migration_records"
  ];
  const {readFileSync} = await import("node:fs");
  const source = readFileSync(new URL("../assets/js/data.js", import.meta.url), "utf8");
  assert.ok(
    source.includes("const MASTER_DATA_NODES=[" + nodes.map(node => JSON.stringify(node)).join(",") + "]"),
    "Emulator test node list must exactly match deleteMasterData MASTER_DATA_NODES"
  );

  const stamp = Date.now();
  const seed = {};
  for (const node of nodes) seed[node] = {["emulator-delete-check-" + stamp]: {sentinel:true}};
  const seedResponse = await fetch(dbUrl("") + "&auth=" + encodeURIComponent(token), {
    method:"PATCH",
    headers:{"content-type":"application/json"},
    body:JSON.stringify(seed)
  });
  assert.equal(seedResponse.ok, true, "Every master-data node must allow authenticated seed writes before deletion");

  const deletion = Object.fromEntries(nodes.map(node => [node, null]));
  const auditId = "emulator-master-delete-" + stamp;
  deletion["audit_logs/" + auditId] = {
    type:"master_data_deleted_all",
    recordedBy:"emulator-test",
    createdAt:stamp,
    retainedAuditLog:true
  };
  const deleteResponse = await fetch(dbUrl("") + "&auth=" + encodeURIComponent(token), {
    method:"PATCH",
    headers:{"content-type":"application/json"},
    body:JSON.stringify(deletion)
  });
  const deleteBody = await deleteResponse.text();
  assert.equal(deleteResponse.ok, true, "Full master-data delete multi-location update must succeed: " + deleteBody);

  for (const node of nodes) {
    const response = await fetch(dbUrl(node) + "&auth=" + encodeURIComponent(token));
    assert.equal(response.ok, true, "Could not verify deleted node " + node);
    assert.equal(await response.json(), null, "Node must be empty after deletion: " + node);
  }
  const auditResponse = await fetch(dbUrl("audit_logs/" + auditId) + "&auth=" + encodeURIComponent(token));
  assert.equal(auditResponse.ok, true);
  const audit = await auditResponse.json();
  assert.equal(audit?.type, "master_data_deleted_all", "Audit log must remain after full deletion");
  assert.equal(audit?.retainedAuditLog, true);

  const cleanup = await fetch(dbUrl("audit_logs/" + auditId) + "&auth=" + encodeURIComponent(token), {method:"DELETE"});
  assert.equal(cleanup.ok, true);
});
