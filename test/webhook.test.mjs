// Voikit webhooks (X-Voikit-Signature: t=<unix>,v1=<hex>), from the shared vectors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyWebhook } from "../dist/esm/index.js";

const V = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));

for (const w of V.webhooks) {
  test(`webhook vector: ${w.name} → ${w.expect}`, () => {
    const r = verifyWebhook({ secret: w.secrets, body: w.body, headers: w.headers, now: w.now * 1000 });
    assert.equal(r.ok ? "ok" : r.reason, w.expect);
    if (r.ok) assert.deepEqual({ event: r.event, id: r.id, attempt: r.attempt, test: r.test }, { event: w.event, id: w.id, attempt: w.attempt, test: w.test });
    const lower = Object.fromEntries(Object.entries(w.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const again = verifyWebhook({ secret: w.secrets.length === 1 ? w.secrets[0] : w.secrets, body: Buffer.from(w.body, "utf8"), headers: new Headers(lower), now: w.now * 1000 });
    assert.equal(again.ok ? "ok" : again.reason, w.expect, "bytes and a Headers object give the same answer");
  });
}

test("toleranceSeconds can be widened for a queue that delivers late", () => {
  const w = V.webhooks.find((x) => x.expect === "expired");
  assert.equal(verifyWebhook({ secret: w.secrets, body: w.body, headers: w.headers, now: w.now * 1000, toleranceSeconds: 900 }).ok, true);
});

test("no secret configured is 'missing', never a pass", () => {
  const w = V.webhooks[0];
  assert.deepEqual(verifyWebhook({ secret: "", body: w.body, headers: w.headers, now: w.now * 1000 }), { ok: false, reason: "missing" });
});
