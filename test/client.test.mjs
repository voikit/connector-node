// pair → sync → events → heartbeat → disconnect against a small Voikit that
// follows the real server's rules (test/mock-voikit.mjs).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pair, VoikitConnector, VoikitError, SDK_VERSION, SYNC_BATCH_MAX } from "../dist/esm/index.js";
import { startMockVoikit, PAIRING_CODE } from "./mock-voikit.mjs";

let mock;
let creds;
const manifest = {
  endpoint: "https://shop.example.com/voikit",
  platform: { name: "my-shop", version: "3.2" },
  streams: ["products", "faq"],
  events: ["order.paid", "cart.abandoned"],
  operations: [{ key: "order_status", title: "Order status", path: "/ops/order_status", params: [{ name: "order_id" }, { name: "phone", from: "context:phone" }] }],
};
const fast = { retries: 3, maxRetryDelayMs: 20 };

before(async () => {
  mock = await startMockVoikit();
});
after(() => mock.close());

test("SDK_VERSION is the package version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(SDK_VERSION, pkg.version);
});

test("a wrong code is refused with Voikit's code and request id, and is not retried", async () => {
  const before = mock.state.requests.length;
  await assert.rejects(
    pair({ host: mock.host, code: "0000-0000", siteUrl: "https://shop.example.com", manifest }),
    (e) => e instanceof VoikitError && e.code === "INVALID_CODE" && e.status === 400 && /^req_/.test(e.requestId),
  );
  assert.equal(mock.state.requests.length, before + 1);
});

test("a host without http(s) is refused before any request", async () => {
  await assert.rejects(pair({ host: "voikit.com", code: "1", siteUrl: "https://a.b", manifest }), (e) => e.code === "BAD_HOST");
});

test("pair: code with dash and Persian digits, kind, versions, trailing slash on host", async () => {
  creds = await pair({ host: mock.host + "/", code: "۱۲۳۴-۵۶۷۸", siteUrl: "https://shop.example.com", manifest, name: "My shop", kind: "custom" });
  assert.equal(creds.host, mock.host);
  assert.equal(creds.connectorId, mock.state.connector.id);
  assert.ok(creds.apiKey.startsWith("agl_sk_") && creds.signingSecret.startsWith("vsec_"));
  const sent = mock.state.requests.at(-1);
  assert.equal(sent.body.kind, "custom");
  assert.equal(sent.body.manifest.connector.name, "voikit-connector-node");
  assert.equal(sent.body.connectorVersion, SDK_VERSION);
  assert.equal(sent.body.platformVersion, "3.2");
  assert.match(sent.headers["user-agent"], /^voikit-connector-node\//);
  assert.deepEqual(sent.body.manifest.events, ["order.paid", "cart.abandoned"]);
});

test("the code works once", async () => {
  await assert.rejects(pair({ host: mock.host, code: PAIRING_CODE, siteUrl: "https://shop.example.com", manifest }), (e) => e.code === "INVALID_CODE");
});

test("credentials are required", () => {
  assert.throws(() => new VoikitConnector({ host: mock.host }), (e) => e.code === "NOT_CONNECTED");
});

test("info", async () => {
  const info = await new VoikitConnector(creds).info();
  assert.equal(info.status, "active");
  assert.deepEqual(info.operations, ["order_status"]);
});

test("fullSync sends 200 at a time, from an async iterable, and removes what was not sent", async () => {
  const voikit = new VoikitConnector(creds, fast);
  async function* catalogue(n) {
    for (let i = 1; i <= n; i++) yield { id: `p-${i}`, name: `Product ${i}`, price: 1000 * i, inStock: i % 2 === 0 };
  }
  const first = await voikit.fullSync("products", catalogue(450));
  assert.equal(first.received, 450);
  assert.equal(first.created, 450);
  assert.equal(first.deleted, 0);
  assert.ok(first.runId);
  const upserts = mock.state.requests.filter((r) => r.body?.action === "upsert");
  assert.deepEqual(upserts.map((r) => r.body.items.length), [SYNC_BATCH_MAX, SYNC_BATCH_MAX, 50]);
  assert.ok(upserts.every((r) => r.body.runId === first.runId));

  const second = await voikit.fullSync("products", catalogue(440));
  assert.equal(second.unchanged, 440);
  assert.equal(second.deleted, 10);
  assert.equal(mock.state.items.products.size, 440);
});

test("an empty full sync removes nothing unless allowEmpty", async () => {
  const voikit = new VoikitConnector(creds, fast);
  const kept = await voikit.fullSync("products", []);
  assert.equal(kept.deleted, 0);
  assert.equal(mock.state.items.products.size, 440);
  assert.equal(mock.state.requests.at(-1).body.allowEmpty, false);
  const gone = await voikit.fullSync("products", [], { allowEmpty: true });
  assert.equal(gone.deleted, 440);
  assert.equal(mock.state.items.products.size, 0);
});

test("start / upsert / finish by hand (a sync that goes on across cron runs)", async () => {
  const voikit = new VoikitConnector(creds, fast);
  await voikit.upsert("faq", [{ id: "old", question: "Old?", answer: "Yes" }]);
  const runId = await voikit.start("faq");
  const part = await voikit.upsert("faq", [{ id: "q1", question: "Delivery?", answer: "<p>2 days</p>" }], runId);
  assert.equal(part.created, 1);
  assert.equal(part.runId, runId);
  const end = await voikit.finish("faq", runId);
  assert.equal(end.deleted, 1);
  await assert.rejects(voikit.finish("faq", runId), (e) => e.code === "RUN_NOT_FOUND" && e.status === 409);
});

test("upsert: changed, unchanged, hidden, bad id, over the plan's limit", async () => {
  const voikit = new VoikitConnector(creds, fast);
  await voikit.upsert("products", [{ id: "a", name: "A", price: 1 }, { id: "b", name: "B", price: 2 }]);
  mock.state.productLimit = 3;
  const r = await voikit.upsert("products", [
    { id: "a", name: "A", price: 1 },
    { id: "b", name: "B", price: 3 },
    { id: "c", name: "C", visible: false },
    { id: "bad id!", name: "X" },
    { id: "d", name: "D" },
    { id: "e", name: "E" },
  ]);
  mock.state.productLimit = Infinity;
  assert.deepEqual([r.unchanged, r.updated, r.failed, r.created, r.overLimit], [1, 1, 1, 1, 1]);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].id, "bad id!");
});

test("remove takes numbers too and sends 1000 at a time", async () => {
  const voikit = new VoikitConnector(creds, fast);
  const before = mock.state.requests.length;
  const r = await voikit.remove("products", ["a", ...Array.from({ length: 1500 }, (_, i) => i)]);
  assert.equal(r.deleted, 1);
  assert.deepEqual(mock.state.requests.slice(before).map((x) => x.body.ids.length), [1000, 501]);
  assert.equal(typeof mock.state.requests.at(-1).body.ids[0], "string");
});

test("a stream the manifest does not list", async () => {
  await assert.rejects(new VoikitConnector(creds, fast).upsert("pages", [{ id: "1", title: "About", content: "…" }]), (e) => e.code === "STREAM_NOT_DECLARED");
});

test("events: 100 at a time, the same id acted on once, bad ones reported", async () => {
  const voikit = new VoikitConnector(creds, fast);
  const events = Array.from({ length: 150 }, (_, i) => ({ id: `order-${i}-paid`, type: "order.paid", occurredAt: new Date("2026-12-01T09:30:00Z"), customer: { phone: "09121234567", name: "Sara" }, data: { orderCode: `DLC-${i}`, total: 1850000, currency: "IRT" } }));
  const before = mock.state.requests.length;
  const first = await voikit.events(events);
  assert.deepEqual([first.received, first.accepted, first.duplicate], [150, 150, 0]);
  assert.deepEqual(mock.state.requests.slice(before).map((x) => x.body.events.length), [100, 50]);
  assert.equal(mock.state.requests[before].body.events[0].occurredAt, "2026-12-01T09:30:00.000Z");
  const again = await voikit.events([...events.slice(0, 5), { id: "x", type: "order.refunded", customer: { phone: "09121234567" } }, { id: "cart-9", type: "cart.abandoned", customer: { phone: "123" } }]);
  assert.deepEqual([again.duplicate, again.failed, again.skipped], [5, 1, 1]);
  assert.equal(again.errors[0].code, "INVALID_EVENT");
});

test("heartbeat: version, stats, a command handed over once, the owner's switches", async () => {
  const voikit = new VoikitConnector(creds, fast);
  mock.state.command = "full_sync";
  mock.state.connector.settings.events["cart.abandoned"] = false;
  const hb = await voikit.heartbeat({ stats: { products: 420 }, lastError: null });
  assert.equal(hb.command, "full_sync");
  assert.equal(hb.status, "active");
  assert.equal(hb.settings.events["cart.abandoned"], false);
  assert.equal(mock.state.connector.lastHeartbeat.connectorVersion, SDK_VERSION);
  assert.deepEqual(mock.state.connector.lastHeartbeat.stats, { products: 420 });
  assert.equal((await voikit.heartbeat()).command, null);
});

test("429 and 5xx are retried (Retry-After respected, but never longer than maxRetryDelayMs)", async () => {
  const voikit = new VoikitConnector(creds, fast);
  mock.state.failNext.push({ status: 429, retryAfter: 30 }, { status: 503 }, { status: 502, html: true });
  const started = Date.now();
  const info = await voikit.info();
  assert.equal(info.status, "active");
  assert.ok(Date.now() - started < 2000, "did not wait 30 s");
});

test("after the last try the error carries status, code and retryAfter", async () => {
  const voikit = new VoikitConnector(creds, { retries: 1, maxRetryDelayMs: 10 });
  mock.state.failNext.push({ status: 429, retryAfter: 7 }, { status: 429, retryAfter: 7 });
  await assert.rejects(voikit.info(), (e) => e instanceof VoikitError && e.status === 429 && e.code === "RATE_LIMIT_EXCEEDED" && e.retryAfter === 7);
});

test("a gateway's HTML error page becomes a clear error, not a JSON crash", async () => {
  const voikit = new VoikitConnector(creds, { retries: 0 });
  mock.state.failNext.push({ status: 502, html: true });
  await assert.rejects(voikit.info(), (e) => e.status === 502 && e.code === "HTTP_502");
});

test("4xx is not retried", async () => {
  const voikit = new VoikitConnector(creds, fast);
  const before = mock.state.requests.length;
  await assert.rejects(voikit.upsert("products", []).then(() => voikit.remove("products", ["x"]).then(() => voikit.finish("products", "nope"))), (e) => e.status === 409);
  assert.equal(mock.state.requests.length, before + 2); // an empty upsert sends nothing
});

test("a Voikit that never answers: TIMEOUT after timeoutMs", async () => {
  const voikit = new VoikitConnector(creds, { retries: 0, timeoutMs: 150 });
  mock.state.failNext.push({ hang: true });
  const started = Date.now();
  await assert.rejects(voikit.info(), (e) => e.code === "TIMEOUT" && e.status === 0);
  assert.ok(Date.now() - started < 1500);
});

test("an unreachable host: NETWORK", async () => {
  const voikit = new VoikitConnector({ ...creds, host: "http://127.0.0.1:1" }, { retries: 1, maxRetryDelayMs: 5 });
  await assert.rejects(voikit.info(), (e) => e.code === "NETWORK" && e.status === 0);
});

test("paused: PAUSED; another key: INVALID_API_KEY", async () => {
  mock.state.connector.status = "paused";
  await assert.rejects(new VoikitConnector(creds, fast).upsert("products", [{ id: "z", name: "Z" }]), (e) => e.code === "PAUSED" && e.status === 409);
  assert.equal((await new VoikitConnector(creds, fast).heartbeat()).status, "paused");
  mock.state.connector.status = "active";
  await assert.rejects(new VoikitConnector({ ...creds, apiKey: "agl_sk_other" }, fast).info(), (e) => e.code === "INVALID_API_KEY" && e.status === 401);
});

test("disconnect: afterwards the key is refused with REVOKED", async () => {
  const voikit = new VoikitConnector(creds, fast);
  assert.deepEqual(await voikit.disconnect(), { disconnected: true });
  await assert.rejects(voikit.info(), (e) => e.code === "REVOKED" && e.status === 401);
});
