// Live questions: the shared vectors (signed as the Voikit server signs), the
// http/Express handler, the Fetch handler, replays and mistakes on our side.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { verifyRequest, verifyRequestAsync, handleOperation, createOperationsHandler, createFetchHandler, NonceCache, samePhone, SDK_VERSION } from "../dist/esm/index.js";

const V = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));

// What Voikit does when it asks (server/modules/knowledge/connectors/signing.ts).
function sign(secret, connectorId, method, path, body, now = Date.now()) {
  const ts = Math.floor(now / 1000);
  const nonce = randomBytes(16).toString("hex");
  const hash = createHash("sha256").update(body).digest("hex");
  return {
    "X-Voikit-Connector": connectorId,
    "X-Voikit-Timestamp": String(ts),
    "X-Voikit-Nonce": nonce,
    "X-Voikit-Signature": "v1=" + createHmac("sha256", secret).update(`v1:${ts}:${nonce}:${method}:${path}:${hash}`).digest("hex"),
  };
}

for (const q of V.liveQuestions) {
  test(`vector: ${q.name} → ${q.expect}`, () => {
    const r = verifyRequest({ secret: V.secret, connectorId: V.connectorId, method: q.method, path: q.path, body: q.body, headers: q.headers, now: q.now * 1000 });
    assert.equal(r.ok ? "ok" : r.reason, q.expect);
    // the same from bytes
    const b = verifyRequest({ secret: V.secret, connectorId: V.connectorId, method: q.method.toLowerCase(), path: q.path, body: Buffer.from(q.body, "utf8"), headers: q.headers, now: q.now * 1000 });
    assert.equal(b.ok ? "ok" : b.reason, q.expect);
  });
}

test("a nonce is accepted once (sync cache and async store)", async () => {
  const q = V.liveQuestions[0];
  const base = { secret: V.secret, connectorId: V.connectorId, method: q.method, path: q.path, body: q.body, headers: q.headers, now: q.now * 1000 };
  const nonces = new NonceCache();
  assert.deepEqual(verifyRequest({ ...base, nonces }), { ok: true });
  assert.deepEqual(verifyRequest({ ...base, nonces }), { ok: false, reason: "replayed" });
  const seen = new Set();
  const redisLike = { check: async (n) => (seen.has(n) ? false : (seen.add(n), true)) };
  assert.deepEqual(await verifyRequestAsync({ ...base, nonces: redisLike }), { ok: true });
  assert.deepEqual(await verifyRequestAsync({ ...base, nonces: redisLike }), { ok: false, reason: "replayed" });
});

test("a bad signature does not use up the nonce", () => {
  const q = V.liveQuestions[0];
  const nonces = new NonceCache();
  const bad = { ...q.headers, "X-Voikit-Signature": "v1=" + "0".repeat(64) };
  assert.equal(verifyRequest({ secret: V.secret, method: q.method, path: q.path, body: q.body, headers: bad, nonces, now: q.now * 1000 }).reason, "bad_signature");
  assert.equal(verifyRequest({ secret: V.secret, method: q.method, path: q.path, body: q.body, headers: q.headers, nonces, now: q.now * 1000 }).ok, true);
});

test("NonceCache forgets after twice the window", () => {
  const c = new NonceCache();
  assert.equal(c.check("a".repeat(32), 1_000_000), true);
  assert.equal(c.check("a".repeat(32), 1_000_000 + 599_000), false);
  assert.equal(c.check("a".repeat(32), 1_000_000 + 601_000), true);
});

for (const [a, b, same] of V.phones) test(`samePhone(${JSON.stringify(a)}, ${JSON.stringify(b)}) = ${same}`, () => assert.equal(samePhone(a, b), same));

const secret = "vsec_live_test";
const connectorId = "11111111-2222-4333-8444-555555555555";
const orders = { 1042: { phone: "09121234567", status: "shipped" } };
const operations = {
  order_status: (params, context) => {
    const o = orders[params.order_id];
    if (!o || !samePhone(o.phone, context.phone)) return { ok: false, message: "No order with this number and phone." };
    return { ok: true, data: { status: o.status }, text: `Order ${params.order_id}: ${o.status}` };
  },
  boom: () => {
    throw new Error("database is down");
  },
  wrong_shape: () => "shipped",
};

async function withSite(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const ask = async (base, path, payload, over = {}) => {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const res = await fetch(base + path, { method: over.method || "POST", headers: { "Content-Type": "application/json", ...sign(over.secret || secret, over.connectorId || connectorId, "POST", over.signedPath || path, body), ...(over.headers || {}) }, body: over.method === "GET" ? undefined : body });
  return { status: res.status, json: await res.json(), cache: res.headers.get("cache-control") };
};
const ctx = (phone, phoneSource = "verified") => ({ phone, phoneSource, channel: "widget", language: "fa" });

test("http handler: ping, an answer, a normal no, unknown operation, privacy", async () => {
  const errors = [];
  await withSite(createOperationsHandler({ secret, connectorId, operations, onError: (e) => errors.push(e) }), async (base) => {
    const ping = await ask(base, "/voikit/ping", { op: "ping", params: {}, context: ctx(null, null) });
    assert.deepEqual([ping.status, ping.json, ping.cache], [200, { ok: true, sdk: SDK_VERSION }, "no-store"]);

    const yes = await ask(base, "/voikit/ops/order_status", { op: "order_status", params: { order_id: "1042" }, context: ctx("+989121234567") });
    assert.deepEqual(yes.json, { ok: true, data: { status: "shipped" }, text: "Order 1042: shipped" });

    const otherPhone = await ask(base, "/voikit/ops/order_status", { op: "order_status", params: { order_id: "1042" }, context: ctx("+989350000000") });
    const noOrder = await ask(base, "/voikit/ops/order_status", { op: "order_status", params: { order_id: "9" }, context: ctx("+989121234567") });
    assert.deepEqual(otherPhone.json, noOrder.json, "not found and phone mismatch read the same");
    assert.equal(otherPhone.status, 200);

    const unknown = await ask(base, "/voikit/ops/stock", { op: "stock", params: {}, context: ctx(null, null) });
    assert.deepEqual([unknown.status, unknown.json.ok], [200, false]);
    const proto = await ask(base, "/voikit/ops/x", { op: "constructor", params: {}, context: ctx(null, null) });
    assert.deepEqual([proto.status, proto.json.ok], [200, false]);

    const noContext = await ask(base, "/voikit/ops/order_status", { op: "order_status", params: { order_id: "1042" } });
    assert.equal(noContext.json.ok, false);
    assert.equal(errors.length, 0);
  });
});

test("http handler: refusals", async () => {
  const errors = [];
  await withSite(createOperationsHandler({ secret, connectorId, operations, onError: (e) => errors.push(e) }), async (base) => {
    const body = { op: "ping", params: {}, context: ctx(null, null) };
    assert.deepEqual((await ask(base, "/voikit/ping", body, { secret: "vsec_other" })).json, { ok: false, message: "bad_signature" });
    assert.equal((await ask(base, "/voikit/ping", body, { secret: "vsec_other" })).status, 401);
    assert.equal((await ask(base, "/voikit/ping", body, { connectorId: "someone-else" })).json.message, "wrong_connector");
    assert.equal((await ask(base, "/voikit/ping?x=1", body, { signedPath: "/voikit/ping" })).json.message, "bad_signature");
    assert.equal((await ask(base, "/voikit/ping?x=1", body)).status, 200, "the query is part of what is signed");
    assert.equal((await ask(base, "/voikit/ping", body, { method: "GET" })).status, 405);
    assert.equal((await ask(base, "/voikit/ping", "not json")).status, 400);

    // replay: the very same signed request twice
    const raw = JSON.stringify(body);
    const headers = { "Content-Type": "application/json", ...sign(secret, connectorId, "POST", "/voikit/ping", raw) };
    const once = await fetch(base + "/voikit/ping", { method: "POST", headers, body: raw });
    const twice = await fetch(base + "/voikit/ping", { method: "POST", headers, body: raw });
    assert.deepEqual([once.status, twice.status, (await twice.json()).message], [200, 401, "replayed"]);

    const boom = await ask(base, "/voikit/ops/boom", { op: "boom", params: {}, context: ctx(null, null) });
    assert.deepEqual([boom.status, boom.json], [500, { ok: false, message: "The site could not answer." }]);
    const shape = await ask(base, "/voikit/ops/wrong_shape", { op: "wrong_shape", params: {}, context: ctx(null, null) });
    assert.equal(shape.status, 500);
    assert.equal(errors.length, 2);
    assert.match(String(errors[0].message), /database is down/, "your own error reaches onError, never the caller");
    assert.match(String(errors[1].message), /must return/);
  });
});

test("Express style: raw body kept by express.json({ verify }), or the body already parsed (a clear error)", async () => {
  const errors = [];
  const handler = createOperationsHandler({ secret, connectorId, operations, onError: (e) => errors.push(e) });
  const body = JSON.stringify({ op: "ping", params: {}, context: ctx(null, null) });
  const fake = (extra) => {
    const out = { status: 0, body: "" };
    const req = { method: "POST", originalUrl: "/api/voikit/ping", url: "/ping", headers: Object.fromEntries(Object.entries(sign(secret, connectorId, "POST", "/api/voikit/ping", body)).map(([k, v]) => [k.toLowerCase(), v])), ...extra };
    const res = { setHeader() {}, end: (t) => (out.body = t), set statusCode(v) { out.status = v; } };
    return { req, res, out };
  };
  const withRaw = fake({ body: JSON.parse(body), rawBody: Buffer.from(body) });
  await handler(withRaw.req, withRaw.res);
  assert.equal(withRaw.out.status, 200, "originalUrl (the mounted path) is what was signed");

  const parsedOnly = fake({ body: JSON.parse(body) });
  await handler(parsedOnly.req, parsedOnly.res);
  assert.equal(parsedOnly.out.status, 500);
  assert.match(String(errors[0].message), /express\.json\(\{ verify/);

  const behindProxy = fake({ body, originalUrl: "/internal/ping" });
  const rewriting = createOperationsHandler({ secret, connectorId, operations, path: () => "/api/voikit/ping" });
  await rewriting(behindProxy.req, behindProxy.res);
  assert.equal(behindProxy.out.status, 200, "path() says what Voikit really called");
});

test("Fetch handler (Next.js, Hono, Bun, Deno, Workers)", async () => {
  const handle = createFetchHandler({ secret, connectorId, operations, onError: () => {} });
  const body = JSON.stringify({ op: "order_status", params: { order_id: "1042" }, context: ctx("09121234567") });
  const req = (path, signedPath = path, method = "POST") => new Request("https://shop.example.com" + path, { method, headers: sign(secret, connectorId, "POST", signedPath, body), body: method === "POST" ? body : undefined });
  const ok = await handle(req("/voikit/ops/order_status?lang=fa"));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).text, "Order 1042: shipped");
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal((await handle(req("/voikit/ops/order_status", "/elsewhere"))).status, 401);
  assert.equal((await handle(req("/voikit/ops/order_status", "/voikit/ops/order_status", "GET"))).status, 405);
});

test("handleOperation: any framework (method, path, headers, raw body)", async () => {
  const body = JSON.stringify({ op: "order_status", params: { order_id: "1042" }, context: ctx("+989121234567") });
  const out = await handleOperation({ secret, connectorId, operations, method: "POST", path: "/voikit/ops/order_status", headers: sign(secret, connectorId, "POST", "/voikit/ops/order_status", body), body });
  assert.deepEqual([out.status, out.body.ok], [200, true]);
});
