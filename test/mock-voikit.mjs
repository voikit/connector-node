// A small Voikit for the tests: the connector routes of /api/v1 with the same
// envelope, codes and rules as the real server (pairing code used once, key
// per connector, sync runs that remove what was not sent, events acted on
// once, heartbeat commands handed over once).
import http from "node:http";

export const PAIRING_CODE = "12345678";
const EVENT_TYPES = ["order.created", "order.paid", "order.shipped", "order.delivered", "order.cancelled", "cart.abandoned", "customer.created"];
const STREAMS = ["products", "faq", "pages"];
const ID_RE = /^[\w.:\-/@]{1,120}$/;

const digits = (v) =>
  String(v ?? "")
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/\D/g, "");

export async function startMockVoikit() {
  const state = {
    codeUsed: false,
    connector: null, // { id, apiKey, signingSecret, manifest, status, settings, kind, name, siteUrl }
    items: { products: new Map(), faq: new Map(), pages: new Map() },
    run: null, // { id, stream, seen:Set, received }
    events: new Map(),
    command: null,
    requests: [],
    failNext: [], // [{ status, retryAfter?, hang? }]
    productLimit: Infinity,
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = null;
    }
    const url = new URL(req.url, "http://x");
    state.requests.push({ method: req.method, path: url.pathname, headers: req.headers, body });
    const send = (status, payload, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify({ ...payload, meta: { requestId: "req_" + state.requests.length, timestamp: new Date().toISOString() } }));
    };
    const ok = (data, status = 200) => send(status, { success: true, data });
    const err = (status, code, message, headers) => send(status, { success: false, error: { code, message } }, headers);

    const fault = state.failNext.shift();
    if (fault) {
      if (fault.hang) return; // never answers: the client's timeout must fire
      if (fault.html) {
        res.writeHead(fault.status, { "Content-Type": "text/html" });
        return res.end("<html>Bad gateway</html>");
      }
      return err(fault.status, fault.code || (fault.status === 429 ? "RATE_LIMIT_EXCEEDED" : "INTERNAL_ERROR"), "injected", fault.retryAfter ? { "Retry-After": String(fault.retryAfter) } : {});
    }

    if (req.method === "POST" && url.pathname === "/api/v1/connectors/pair") {
      if (digits(body?.code) !== PAIRING_CODE || state.codeUsed) return err(400, "INVALID_CODE", "The pairing code is not valid or has expired.");
      let site;
      try {
        site = new URL(String(body.siteUrl));
      } catch {
        return err(422, "BAD_MANIFEST", "siteUrl: Site address is not a valid URL.");
      }
      const m = body.manifest || {};
      if (m.endpoint && new URL(m.endpoint).hostname !== site.hostname) return err(422, "BAD_MANIFEST", "endpoint: The operations endpoint must be on the same host as the site.");
      state.codeUsed = true;
      state.connector = {
        id: "c0ffee00-1111-4222-8333-444455556666",
        apiKey: "agl_sk_mock_" + Math.random().toString(36).slice(2),
        signingSecret: "vsec_mock_" + Math.random().toString(36).slice(2),
        manifest: m,
        status: "active",
        kind: ["wordpress", "digilara", "custom"].includes(body.kind) ? body.kind : "custom",
        name: body.name || site.hostname,
        siteUrl: site.origin,
        connectorVersion: body.connectorVersion,
        settings: { streams: { products: true, faq: true, pages: true }, events: Object.fromEntries((m.events || []).map((e) => [e, true])) },
      };
      const c = state.connector;
      return ok({ connector: view(c), credentials: { apiKey: c.apiKey, signingSecret: c.signingSecret }, endpoints: { self: `/api/v1/connectors/${c.id}`, sync: `/api/v1/connectors/${c.id}/sync` } }, 201);
    }

    const match = url.pathname.match(/^\/api\/v1\/connectors\/([^/]+)(\/[a-z]+)?$/);
    if (!match) return err(404, "NOT_FOUND", "Not found.");
    const c = state.connector;
    const auth = String(req.headers.authorization || "");
    if (!auth.startsWith("Bearer ")) return err(401, "UNAUTHORIZED", "API key is required.");
    if (!c || auth.slice(7) !== c.apiKey) return err(401, "INVALID_API_KEY", "Invalid or expired API key.");
    if (decodeURIComponent(match[1]) !== c.id) return err(404, "NOT_FOUND", "No connector with this id for this key.");
    if (c.status === "revoked") return err(401, "REVOKED", "This connector was disconnected in Voikit. Pair it again.");
    if (body === null) return err(400, "VALIDATION_ERROR", "Body is not JSON.");
    const action = match[2] || "";

    if (req.method === "GET" && action === "") return ok(view(c));

    if (req.method === "POST" && action === "/heartbeat") {
      if (body.manifest) c.manifest = body.manifest;
      c.lastHeartbeat = body;
      const command = state.command;
      state.command = null;
      return ok({ status: c.status === "paused" ? "paused" : "active", command, settings: c.settings, serverTime: new Date().toISOString() });
    }

    if (req.method === "POST" && action === "/disconnect") {
      c.status = "revoked";
      return ok({ disconnected: true });
    }

    if (req.method === "POST" && action === "/events") {
      if (c.status === "paused") return err(409, "PAUSED", "The owner paused this connector in Voikit.");
      if (!Array.isArray(body.events)) return err(400, "VALIDATION_ERROR", "Send { events: [...] }.");
      if (body.events.length > 100) return err(413, "TOO_MANY", "At most 100 events per request.");
      const out = { received: body.events.length, accepted: 0, duplicate: 0, skipped: 0, failed: 0, errors: [] };
      for (const e of body.events) {
        if (!ID_RE.test(String(e?.id ?? "")) || !EVENT_TYPES.includes(e?.type)) {
          out.failed++;
          out.errors.push({ id: typeof e?.id === "string" ? e.id : null, code: "INVALID_EVENT", message: "type: Unknown event type." });
        } else if (state.events.has(e.id)) out.duplicate++;
        else if (c.settings.events[e.type] === false || digits(e.customer?.phone).length < 10) {
          state.events.set(e.id, e);
          out.skipped++;
        } else {
          state.events.set(e.id, e);
          out.accepted++;
        }
      }
      return ok(out);
    }

    if (req.method === "POST" && action === "/sync") {
      const { stream, action: act } = body;
      if (!STREAMS.includes(stream)) return err(400, "BAD_STREAM", "stream must be one of: products, faq, pages.");
      if (!["upsert", "delete", "start", "finish"].includes(act)) return err(400, "BAD_ACTION", "action must be upsert, delete, start or finish.");
      if (c.status === "paused") return err(409, "PAUSED", "The owner paused this connector in Voikit.");
      if (c.manifest?.streams && !c.manifest.streams.includes(stream)) return err(409, "STREAM_NOT_DECLARED", `The manifest does not list "${stream}".`);
      if (!c.settings.streams[stream]) return err(409, "STREAM_DISABLED", `The owner turned off syncing ${stream}.`);
      const s = { runId: null, received: 0, created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0, overLimit: 0, errors: [] };
      const store = state.items[stream];
      const openRun = (id) => (state.run && state.run.id === id && state.run.stream === stream ? state.run : null);
      if (act === "start") {
        state.run = { id: "run_" + (state.requests.length + 1), stream, seen: new Set(), received: 0 };
        s.runId = state.run.id;
        return ok(s);
      }
      if (act === "finish") {
        const run = openRun(body.runId);
        if (!run) return err(409, "RUN_NOT_FOUND", "This full sync run is not open.");
        if (run.received > 0 || body.allowEmpty === true) {
          for (const id of [...store.keys()]) if (!run.seen.has(id)) (store.delete(id), s.deleted++);
        }
        state.run = null;
        s.runId = run.id;
        return ok(s);
      }
      if (act === "delete") {
        const ids = Array.isArray(body.ids) ? body.ids.slice(0, 1000) : [];
        if (!ids.length) return err(400, "EMPTY", "ids is empty.");
        for (const id of ids) if (store.delete(String(id))) s.deleted++;
        return ok(s);
      }
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) return err(400, "EMPTY", "items is empty.");
      if (items.length > 200) return err(413, "TOO_MANY", "At most 200 items per request.");
      const run = body.runId ? openRun(body.runId) : null;
      if (body.runId && !run) return err(409, "RUN_NOT_FOUND", "This full sync run is not open.");
      s.received = items.length;
      if (run) run.received += items.length;
      for (const it of items) {
        const id = String(it?.id ?? "");
        if (!ID_RE.test(id)) {
          s.failed++;
          s.errors.push({ id: id.slice(0, 40), error: "Item id is not valid." });
          continue;
        }
        if (run) run.seen.add(id);
        const gone = (it.status && !["publish", "active"].includes(it.status)) || it.visible === false;
        if (gone) {
          if (store.delete(id)) s.deleted++;
          continue;
        }
        const text = JSON.stringify(it);
        if (!store.has(id)) {
          if (stream === "products" && store.size >= state.productLimit) {
            s.overLimit++;
            continue;
          }
          store.set(id, text);
          s.created++;
        } else if (store.get(id) === text) s.unchanged++;
        else (store.set(id, text), s.updated++);
      }
      s.runId = run ? run.id : null;
      return ok(s);
    }

    return err(404, "NOT_FOUND", "Not found.");
  });

  const view = (c) => ({ id: c.id, name: c.name, kind: c.kind, siteUrl: c.siteUrl, status: c.status, settings: c.settings, folderId: null, operations: (c.manifest?.operations || []).map((o) => o.key), lastSyncAt: null });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    state,
    host: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))),
  };
}
