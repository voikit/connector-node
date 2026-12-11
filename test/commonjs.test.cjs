// require() gets the same package (dist/cjs).
const { test } = require("node:test");
const assert = require("node:assert/strict");

test("CommonJS: require('@voikit/connector') works and has the same exports as import", async () => {
  const cjs = require("../dist/cjs/index.js");
  const esm = await import("../dist/esm/index.js");
  assert.deepEqual(Object.keys(cjs).sort(), Object.keys(esm).sort());
  assert.equal(cjs.samePhone("09121234567", "+989121234567"), true);
  assert.equal(typeof cjs.VoikitConnector, "function");
});
