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
    body: JSON.stringify({email:"emulator-test@example.invalid",password:"EmulatorPass123!",returnSecureToken:true})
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


  // Validate the additional constraints in the proposed Rules, only against the disposable emulator.
  const authQuery = "&auth=" + encodeURIComponent(token);
  const validDeposit = await fetch(dbUrl("deposits/emulator-house/air") + authQuery, {
    method:"PUT", headers:{"content-type":"application/json"}, body:JSON.stringify(12500)
  });
  assert.equal(validDeposit.ok, true, "Non-negative Air deposit should be accepted");
  const invalidDeposit = await fetch(dbUrl("deposits/emulator-house/air") + authQuery, {
    method:"PUT", headers:{"content-type":"application/json"}, body:JSON.stringify(-1)
  });
  assert.equal(invalidDeposit.status, 401, "Negative Air deposit should be rejected");

  const invalidBalance = await fetch(dbUrl("category_balances/kas/balance") + authQuery, {
    method:"PUT", headers:{"content-type":"application/json"}, body:JSON.stringify(-1)
  });
  assert.equal(invalidBalance.status, 401, "Negative category balance should be rejected");

  const balancedJournal = await fetch(dbUrl("journal_entries/emulator-balanced") + authQuery, {
    method:"PUT", headers:{"content-type":"application/json"},
    body:JSON.stringify({totals:{debit:100,credit:100},lines:[]})
  });
  assert.equal(balancedJournal.ok, true, "Balanced journal should be accepted");
  const unbalancedJournal = await fetch(dbUrl("journal_entries/emulator-unbalanced") + authQuery, {
    method:"PUT", headers:{"content-type":"application/json"},
    body:JSON.stringify({totals:{debit:100,credit:99},lines:[]})
  });
  assert.equal(unbalancedJournal.status, 401, "Unbalanced journal should be rejected");

  const auditCreate = await fetch(dbUrl("audit_logs/emulator-immutable") + authQuery, {
    method:"PUT", headers:{"content-type":"application/json"},
    body:JSON.stringify({type:"emulator_test",createdAt:Date.now()})
  });
  assert.equal(auditCreate.ok, true, "New audit log should be accepted");
  const auditUpdate = await fetch(dbUrl("audit_logs/emulator-immutable") + authQuery, {
    method:"PATCH", headers:{"content-type":"application/json"},
    body:JSON.stringify({type:"tampered"})
  });
  assert.equal(auditUpdate.status, 401, "Existing audit log should be immutable");

  const cleanup = await fetch(dbUrl(root) + "&auth=" + encodeURIComponent(token), {method:"DELETE"});
  assert.equal(cleanup.ok, true);
  const cleanupIndex = await fetch(dbUrl(allowedPath) + "&auth=" + encodeURIComponent(token), {method:"DELETE"});
  assert.equal(cleanupIndex.ok, true);
});
