# @voikit/connector

Connect any store, CMS, CRM or in-house system to [Voikit](https://voikit.ai), the AI call-center and
conversation platform:

- **Knowledge sync** — your products, FAQ and pages stay current in the AI assistant's knowledge.
- **Live questions** — the assistant asks *your* system for order status or stock, signed, with the customer's
  phone taken from the conversation (never from the AI).
- **Store events** — tell the account's CRM that an order was paid or a cart was left; follow-ups start by themselves.
- **Webhooks** — verify what Voikit sends you (call ended, summary ready, booking, form, CRM changes).

Node 18+, no dependencies, ESM and CommonJS, TypeScript types included. The same protocol is available for
[PHP](https://packagist.org/packages/voikit/connector) and [Python](https://pypi.org/project/voikit-connector/), and as
the WordPress/WooCommerce plugin **Voikit Connect**. فارسی: [README.fa.md](./README.fa.md)

```bash
npm install @voikit/connector
```

## 1. Pair (once)

In the Voikit panel: **My business → Knowledge → Add knowledge → My own system** and make a pairing code (8 digits, 10 minutes,
single use).

```js
import { pair } from "@voikit/connector";

const creds = await pair({
  host: "https://voikit.com",            // inside Iran; https://voikit.ai elsewhere
  code: "1234-5678",
  siteUrl: "https://shop.example.com",
  manifest: {
    endpoint: "https://shop.example.com/voikit",   // where live questions arrive (same host as siteUrl)
    platform: { name: "my-shop", version: "3.2" },
    streams: ["products", "faq", "pages"],
    events: ["order.paid", "order.shipped", "cart.abandoned"],
    operations: [
      {
        key: "order_status",
        title: "Order status",
        description: "Status and tracking code of an order",
        path: "/ops/order_status",
        params: [
          { name: "order_id", label: "Order number", pattern: "^\\d{1,12}$" },
          { name: "phone", from: "context:phone" },   // filled by Voikit, never by the AI
        ],
      },
    ],
  },
});
// { host, connectorId, apiKey, signingSecret } — store them encrypted. They are not shown again.
```

## 2. Sync

```js
import { VoikitConnector } from "@voikit/connector";

const voikit = new VoikitConnector(creds);          // { retries: 3, timeoutMs: 30000 } by default

// Everything (Voikit removes what you no longer send). Arrays or async iterables.
await voikit.fullSync("products", allProducts());

// Changes as they happen
await voikit.upsert("products", [{ id: "11", name: "Running shoe", price: 1200000, salePrice: 990000, inStock: true }]);
await voikit.remove("products", ["12"]);

// Every few minutes
const hb = await voikit.heartbeat({ stats: { products: 420 } });
if (hb.command === "full_sync") await voikit.fullSync("products", allProducts());
```

A full sync that does not fit in one run: `const runId = await voikit.start("products")`, then
`voikit.upsert("products", page, runId)` for each page (in as many runs as it takes), then
`voikit.finish("products", runId)`.

| Stream | Item |
|---|---|
| `products` | `id`, `name`, `description`, `url`, `images[]`, `sku`, `category`, `price`, `salePrice`, `currency`, `inStock`, `stockQuantity`, `attributes{}`, `variants[]`, `status`, `visible` |
| `faq` | `id`, `question`, `answer` (text or HTML), `alternatives[]`, `status` |
| `pages` | `id`, `title`, `content` (text or HTML), `url`, `type`, `status` |

Ids are yours (letters, digits and `. _ - : / @`, up to 120). A `status` other than `publish`/`active`, or
`visible: false`, removes the item. Unchanged items cost nothing. `overLimit` counts products that did not fit the
account's plan — send the ones that matter most first.

## 3. Store events (for the CRM)

```js
await voikit.events([
  {
    id: "order-1042-paid",                 // stable: the same happening always has the same id
    type: "order.paid",
    occurredAt: new Date(),
    customer: { phone: "09121234567", name: "Sara" },
    data: { orderCode: "DLC-1042", total: 1850000, currency: "IRT", items: 2, url: "https://shop.example.com/o/1042" },
  },
]);
// → { received, accepted, duplicate, skipped, failed, errors }
```

Types: `order.created`, `order.paid`, `order.shipped`, `order.delivered`, `order.cancelled`, `cart.abandoned`,
`customer.created` (declare the ones you send in `manifest.events`). The same id twice is acted on once, so sending
again after a failure is safe. Never send an address, an e-mail or a payment detail.

## 4. Answer live questions

```js
import express from "express";
import { createOperationsHandler, samePhone } from "@voikit/connector";

const app = express();

// Before express.json(): the signature is over the raw body.
app.use("/voikit", createOperationsHandler({
  secret: creds.signingSecret,
  connectorId: creds.connectorId,
  operations: {
    async order_status({ order_id }, context) {
      const order = await db.orders.find(order_id);
      // One answer for "not found" and "not yours": never confirm that an order exists.
      if (!order || !samePhone(order.phone, context.phone)) return { ok: false, message: "No order with this number and phone." };
      return { ok: true, data: { status: order.status, tracking: order.tracking }, text: `Order ${order.id}: ${order.statusLabel}` };
    },
  },
}));
```

The handler checks the connector id, the signature, the 300-second window and that the nonce was not seen before,
and answers Voikit's connection test (`POST <endpoint>/ping`).

- **Next.js / Hono / Bun / Deno / Workers:** `export const POST = createFetchHandler({ secret, connectorId, operations })`.
- **Anything else:** `const { status, body } = await handleOperation({ secret, connectorId, operations, method, path, headers, body: rawBody })`.
- **Several processes:** pass `nonces: { check: async (n) => (await redis.set("vk:" + n, 1, "NX", "EX", 600)) === "OK" }`.
- **Behind a proxy that rewrites the path:** pass `path: () => "/voikit" + req.url` (what Voikit really called).
- `context.phoneSource` is `verified` (the channel or an SMS code proved it), `contact` (on the customer's record) or
  `stated` (typed just now). A `stated` phone proves nothing: answer only together with the order number, and list a
  phone's orders only for `verified`.

## 5. Verify Voikit webhooks

```js
import { verifyWebhook } from "@voikit/connector";

app.post("/hooks/voikit", express.raw({ type: "application/json" }), (req, res) => {
  const hook = verifyWebhook({ secret: process.env.VOIKIT_WEBHOOK_SECRET, body: req.body, headers: req.headers });
  if (!hook.ok) return res.status(401).end();
  if (alreadyHandled(hook.id)) return res.status(200).end();   // the same id on every retry
  const event = JSON.parse(req.body);                           // { id, event: "call.ended", data: { call, contact, result… } }
  queue.add(event);
  res.status(200).end();                                        // answer fast; Voikit retries on anything else
});
```

`secret` may be an array while you rotate a secret (Voikit signs with the old one too for 24 hours).

## Errors

Every failure is a `VoikitError` with `status` (0 when Voikit could not be reached), `code`, `message`, `retryAfter`
and `requestId` (give it to support). Network errors, timeouts, 429 and 5xx are retried with backoff.

| Code | Meaning | What to do |
|---|---|---|
| `INVALID_CODE` | wrong, used or expired pairing code | make a new code in the panel |
| `SITE_MISMATCH` | the code was made for another site | make a code for this site |
| `BAD_MANIFEST` | the manifest was refused | fix the field named in the message |
| `PLAN_FEATURE` / `LIMIT` | not in the account's plan, or its connector limit is reached | the owner upgrades or disconnects one |
| `PAUSED` | the owner paused the connector | wait; the heartbeat says when it is active again |
| `REVOKED` | disconnected in Voikit | pair again |
| `STREAM_DISABLED` / `STREAM_NOT_DECLARED` | the owner switched the stream off / it is not in your manifest | skip it / send the manifest with a heartbeat |
| `RUN_NOT_FOUND` | the full sync run is not open | `start()` again |
| `RATE_LIMIT_EXCEEDED` | too many requests | retried for you; `retryAfter` says how long |
| `TIMEOUT` / `NETWORK` | no answer / unreachable | retried for you; keep what you queued and try later |

## Security

- The key syncs this connector only (scope `connector:sync`); it cannot read or change anything else in the account.
- Keep `apiKey` and `signingSecret` in a secret store or environment variables, never in code or the browser.
- Always verify signatures before trusting a request, and compare phones with `samePhone()` before telling
  anything about one customer.

Full reference: `https://voikit.com/api/docs` · `https://voikit.ai/api/docs` (Site & store connectors).

## License

MIT
