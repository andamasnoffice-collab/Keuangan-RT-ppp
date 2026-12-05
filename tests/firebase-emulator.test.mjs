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

  const cleanup = await fetch(dbUrl(root) + "&auth=" + encodeURIComponent(token), {method:"DELETE"});
  assert.equal(cleanup.ok, true);
  const cleanupIndex = await fetch(dbUrl(allowedPath) + "&auth=" + encodeURIComponent(token), {method:"DELETE"});
  assert.equal(cleanupIndex.ok, true);
});
