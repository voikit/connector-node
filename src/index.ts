/**
 * ============================================================
 * @voikit/connector — connect any store, CMS, CRM or in-house system to Voikit.
 *
 *   pair()                     one-time code from the Voikit panel → credentials
 *   new VoikitConnector()      sync products / FAQ / pages, store events for the
 *                              CRM, heartbeat, disconnect
 *   verifyRequest()            check a live question really comes from Voikit
 *   handleOperation()          verify + dispatch a live question (any framework)
 *   createOperationsHandler()  the same as a (req, res) handler (http, Express)
 *   createFetchHandler()       the same as a (Request) → Response handler
 *                              (Next.js, Hono, Bun, Deno, Workers)
 *   verifyWebhook()            check a Voikit webhook (call ended, booking, CRM…)
 *
 * No dependencies; Node 18+ (global fetch and crypto). The protocol is in the
 * Voikit API reference (/api/docs, "Site & store connectors").
 * ============================================================
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const SDK_VERSION = "1.2.1";
/** Items in one sync request. */
export const SYNC_BATCH_MAX = 200;
/** Ids in one delete request. */
export const DELETE_BATCH_MAX = 1000;
/** Store events in one request. */
export const EVENTS_BATCH_MAX = 100;
/** Seconds a signed request stays valid. */
export const SIGNATURE_WINDOW_SECONDS = 300;

export const STREAMS = ["products", "faq", "pages"] as const;
export type Stream = (typeof STREAMS)[number];

/** How the Voikit panel shows the connection. */
export const KINDS = ["wordpress", "digilara", "custom"] as const;
export type Kind = (typeof KINDS)[number];

/** What a store may tell the account's CRM. */
export const EVENT_TYPES = ["order.created", "order.paid", "order.shipped", "order.delivered", "order.cancelled", "cart.abandoned", "customer.created"] as const;
export type StoreEventType = (typeof EVENT_TYPES)[number];

const USER_AGENT = `voikit-connector-node/${SDK_VERSION}`;

// ── what you declare ────────────────────────────────────────────────────────

export interface OperationParam {
  name: string;
  label?: string;
  description?: string;
  required?: boolean;
  pattern?: string;
  example?: string;
  /** "model": the AI asks the customer. "context:phone": Voikit fills the customer's phone from the conversation. */
  from?: "model" | "context:phone";
}

export interface OperationDefinition {
  /** a-z, 0-9 and _ (2 to 41 characters, starting with a letter). */
  key: string;
  title: string;
  description?: string;
  triggerPhrases?: string[];
  /** Appended to the manifest's endpoint, e.g. "/ops/order_status". */
  path: string;
  params?: OperationParam[];
  responsePath?: string | null;
  responseTemplate?: string | null;
  /** 0 to 300. An operation with a "context:phone" parameter is never cached. */
  cacheSeconds?: number;
  /** 1000 to 10000 (default 6000). */
  timeoutMs?: number;
}

export interface Manifest {
  /** Base URL of your live questions, on the same host as siteUrl. */
  endpoint?: string;
  platform?: { name: string; version?: string; extensions?: Record<string, string> };
  connector?: { name: string; version?: string };
  streams?: Stream[];
  /** At most 8. */
  operations?: OperationDefinition[];
  /** Store events this system sends to the CRM (none unless declared). */
  events?: StoreEventType[];
}

export interface Credentials {
  /** Your Voikit address, e.g. https://voikit.com (Iran) or https://voikit.ai */
  host: string;
  connectorId: string;
  /** Keep it secret: syncs for this connector only. */
  apiKey: string;
  /** Keep it secret: verifies live questions. */
  signingSecret: string;
}

// ── what you send ───────────────────────────────────────────────────────────

export interface ProductVariant {
  title?: string;
  attributes?: Record<string, string>;
  sku?: string;
  price?: number | null;
  salePrice?: number | null;
  stock?: number | null;
}

export interface Product {
  /** Your own id: letters, digits and . _ - : / @ (up to 120). */
  id: string;
  name: string;
  description?: string;
  url?: string;
  images?: string[];
  sku?: string;
  category?: string;
  price?: number | null;
  salePrice?: number | null;
  currency?: "IRT" | "IRR" | "USD" | "EUR" | "AED" | "TRY";
  inStock?: boolean;
  stockQuantity?: number | null;
  attributes?: Record<string, string>;
  variants?: ProductVariant[];
  /** Anything but "publish"/"active" removes it. */
  status?: string;
  /** false removes it. */
  visible?: boolean;
}

export interface Faq {
  id: string;
  question: string;
  /** Text or HTML. */
  answer: string;
  alternatives?: string[];
  status?: string;
}

export interface Page {
  id: string;
  title: string;
  /** Text or HTML. */
  content: string;
  url?: string;
  type?: string;
  status?: string;
}

export type Item = Product | Faq | Page;

export interface SyncSummary {
  runId: string | null;
  received: number;
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  failed: number;
  /** Products that did not fit the account's plan. */
  overLimit: number;
  errors: Array<{ id: string; error: string }>;
}

export interface StoreEvent {
  /** Stable: the same happening always has the same id (it is acted on once). */
  id: string;
  type: StoreEventType;
  /** ISO-8601 or a Date; now when left out. */
  occurredAt?: string | Date;
  customer: { phone: string; name?: string | null };
  /** Never send an address, an e-mail or a payment detail. */
  data?: {
    orderCode?: string;
    total?: number;
    currency?: string;
    items?: number;
    lines?: number;
    titles?: string[];
    status?: string;
    payment?: string;
    carrier?: string;
    trackingCode?: string;
    url?: string;
  };
}

export interface EventsSummary {
  received: number;
  accepted: number;
  duplicate: number;
  skipped: number;
  failed: number;
  errors: Array<{ id: string | null; code: string; message: string }>;
}

export interface ConnectorSettings {
  streams: Record<Stream, boolean>;
  events?: Partial<Record<StoreEventType, boolean>>;
}

export interface ConnectorInfo {
  id: string;
  name: string;
  kind: Kind;
  siteUrl: string;
  status: "active" | "paused" | "error" | "revoked";
  settings: ConnectorSettings;
  folderId: string | null;
  operations: string[];
  lastSyncAt: string | null;
}

export interface HeartbeatReply {
  status: "active" | "paused";
  /** Handed over once. */
  command: "full_sync" | null;
  settings: ConnectorSettings;
  serverTime: string;
}

// ── errors and the HTTP call ────────────────────────────────────────────────

export class VoikitError extends Error {
  /** HTTP status; 0 when Voikit could not be reached. */
  public status: number;
  /** A stable code: INVALID_CODE, PAUSED, REVOKED, RATE_LIMIT_EXCEEDED, NETWORK, TIMEOUT… */
  public code: string;
  /** Seconds, from Retry-After. */
  public retryAfter?: number;
  /** Give this to Voikit support. */
  public requestId?: string;
  public details?: unknown;

  constructor(status: number, code: string, message: string, extra: { retryAfter?: number; requestId?: string; details?: unknown } = {}) {
    super(message);
    this.name = "VoikitError";
    this.status = status;
    this.code = code;
    this.retryAfter = extra.retryAfter;
    this.requestId = extra.requestId;
    this.details = extra.details;
  }
}

type Fetch = typeof fetch;

export interface ClientOptions {
  /** Your own fetch (tests, proxies). */
  fetch?: Fetch;
  /** Extra tries after a network error, 429 or 5xx (default 3). */
  retries?: number;
  /** Per request, milliseconds (default 30000). */
  timeoutMs?: number;
  /** Longest wait between tries, milliseconds (default 60000). */
  maxRetryDelayMs?: number;
}

const trimHost = (h: string) => String(h || "").trim().replace(/\/+$/, "");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function checkHost(host: string): string {
  const h = trimHost(host);
  if (!/^https?:\/\/[^\s/]+/i.test(h)) throw new VoikitError(0, "BAD_HOST", 'host must be your Voikit address, e.g. "https://voikit.com".');
  return h;
}

async function call<T>(f: Fetch, url: string, init: RequestInit, o: { retries: number; timeoutMs: number; maxRetryDelayMs: number }): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const backoff = Math.min(o.maxRetryDelayMs, 500 * 2 ** attempt);
    let res: Response;
    let text: string;
    try {
      res = await f(url, { ...init, signal: AbortSignal.timeout(o.timeoutMs) });
      text = await res.text();
    } catch (e: any) {
      if (attempt < o.retries) {
        await sleep(backoff);
        continue;
      }
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new VoikitError(0, timedOut ? "TIMEOUT" : "NETWORK", timedOut ? `Voikit did not answer in ${o.timeoutMs} ms.` : `Could not reach Voikit: ${e?.message || e}`);
    }
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (res.ok && json && json.success === true) return json.data as T;
    const retryAfter = Number(res.headers.get("retry-after")) || undefined;
    if ((res.status === 429 || res.status >= 500) && attempt < o.retries) {
      await sleep(retryAfter ? Math.min(o.maxRetryDelayMs, retryAfter * 1000) : backoff);
      continue;
    }
    const error = json && typeof json.error === "object" && json.error ? json.error : {};
    throw new VoikitError(
      res.status,
      String(error.code || (res.ok ? "BAD_RESPONSE" : `HTTP_${res.status}`)),
      String(error.message || (res.ok ? "Voikit sent an unexpected reply." : `Voikit answered HTTP ${res.status}`)),
      { retryAfter, requestId: json?.meta?.requestId, details: error.details },
    );
  }
}

const jsonHeaders = (extra: Record<string, string> = {}) => ({ "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT, ...extra });

// ── pairing ─────────────────────────────────────────────────────────────────

export interface PairOptions {
  /** Your Voikit address: https://voikit.com (Iran) or https://voikit.ai */
  host: string;
  /** The owner's code from the panel: 8 digits, 10 minutes, single use. */
  code: string;
  /** This system's address. A code made for one site works only from it. */
  siteUrl: string;
  manifest: Manifest;
  /** The name the panel shows. */
  name?: string;
  kind?: Kind;
  connectorVersion?: string;
  platformVersion?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

/**
 * Exchanges the owner's pairing code (Knowledge → Add knowledge → My own
 * system in the Voikit panel) for this connector's credentials. Store them
 * encrypted; they are not shown again. Never retried: the code is single use.
 */
export async function pair(opts: PairOptions): Promise<Credentials> {
  const host = checkHost(opts.host);
  const manifest: Manifest = { connector: { name: "voikit-connector-node", version: SDK_VERSION }, ...opts.manifest };
  const data = await call<any>(
    opts.fetch || fetch,
    `${host}/api/v1/connectors/pair`,
    {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        code: opts.code,
        siteUrl: opts.siteUrl,
        name: opts.name,
        kind: opts.kind && (KINDS as readonly string[]).includes(opts.kind) ? opts.kind : "custom",
        manifest,
        connectorVersion: opts.connectorVersion || manifest.connector?.version || SDK_VERSION,
        platformVersion: opts.platformVersion || manifest.platform?.version,
      }),
    },
    { retries: 0, timeoutMs: opts.timeoutMs ?? 30_000, maxRetryDelayMs: 0 },
  );
  if (!data?.connector?.id || !data?.credentials?.apiKey || !data?.credentials?.signingSecret) {
    throw new VoikitError(200, "BAD_RESPONSE", "Voikit's pairing reply had no credentials.");
  }
  return { host, connectorId: String(data.connector.id), apiKey: String(data.credentials.apiKey), signingSecret: String(data.credentials.signingSecret) };
}

// ── the connector ───────────────────────────────────────────────────────────

function emptySummary(runId: string | null): SyncSummary {
  return { runId, received: 0, created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0, overLimit: 0, errors: [] };
}

function add(t: SyncSummary, s: Partial<SyncSummary> | null | undefined) {
  if (!s) return;
  t.received += Number(s.received) || 0;
  t.created += Number(s.created) || 0;
  t.updated += Number(s.updated) || 0;
  t.unchanged += Number(s.unchanged) || 0;
  t.deleted += Number(s.deleted) || 0;
  t.failed += Number(s.failed) || 0;
  t.overLimit += Number(s.overLimit) || 0;
  t.errors.push(...(s.errors || []).slice(0, Math.max(0, 50 - t.errors.length)));
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export class VoikitConnector {
  private readonly creds: Credentials;
  private readonly host: string;
  private readonly fetch: Fetch;
  private readonly retries: number;
  private readonly timeoutMs: number;
  private readonly maxRetryDelayMs: number;

  constructor(credentials: Credentials, opts: ClientOptions = {}) {
    if (!credentials || !credentials.connectorId || !credentials.apiKey) {
      throw new VoikitError(0, "NOT_CONNECTED", "Credentials are missing (host, connectorId, apiKey, signingSecret): pair() first.");
    }
    this.creds = credentials;
    this.host = checkHost(credentials.host);
    this.fetch = opts.fetch || fetch;
    this.retries = opts.retries ?? 3;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetryDelayMs = opts.maxRetryDelayMs ?? 60_000;
  }

  private request<T>(method: string, suffix: string, body?: unknown): Promise<T> {
    return call<T>(
      this.fetch,
      `${this.host}/api/v1/connectors/${encodeURIComponent(this.creds.connectorId)}${suffix}`,
      { method, headers: jsonHeaders({ Authorization: `Bearer ${this.creds.apiKey}` }), body: body === undefined ? undefined : JSON.stringify(body) },
      { retries: this.retries, timeoutMs: this.timeoutMs, maxRetryDelayMs: this.maxRetryDelayMs },
    );
  }

  private sync(body: Record<string, unknown>): Promise<SyncSummary> {
    return this.request<SyncSummary>("POST", "/sync", body);
  }

  /** The connector as Voikit sees it (status and the owner's settings). */
  info(): Promise<ConnectorInfo> {
    return this.request<ConnectorInfo>("GET", "");
  }

  /**
   * Call every few minutes. Send `manifest` when it changed. Act on `command`
   * ("full_sync", handed over once) and on `settings` (the owner's switches).
   */
  heartbeat(body: { manifest?: Manifest; stats?: Record<string, number>; lastError?: string | null; platformVersion?: string; connectorVersion?: string } = {}): Promise<HeartbeatReply> {
    return this.request<HeartbeatReply>("POST", "/heartbeat", { connectorVersion: SDK_VERSION, ...body });
  }

  /** Adds or updates items (any number; sent 200 at a time). Unchanged items are skipped by Voikit. */
  async upsert(stream: Stream, items: Item[], runId?: string): Promise<SyncSummary> {
    const total = emptySummary(runId ?? null);
    for (const part of chunks(items, SYNC_BATCH_MAX)) add(total, await this.sync({ stream, action: "upsert", items: part, ...(runId ? { runId } : {}) }));
    return total;
  }

  /** Removes items by your ids (any number; sent 1000 at a time). */
  async remove(stream: Stream, ids: Array<string | number>, runId?: string): Promise<SyncSummary> {
    const total = emptySummary(runId ?? null);
    for (const part of chunks(ids.map(String), DELETE_BATCH_MAX)) add(total, await this.sync({ stream, action: "delete", ids: part, ...(runId ? { runId } : {}) }));
    return total;
  }

  /** Opens a full sync of one stream; returns its runId (send upserts with it, then finish()). A new start abandons an open run. */
  async start(stream: Stream): Promise<string> {
    const { runId } = await this.sync({ stream, action: "start" });
    if (!runId) throw new VoikitError(200, "BAD_RESPONSE", "Voikit did not return a runId.");
    return String(runId);
  }

  /** Closes a full sync: Voikit removes what the run did not send (never on an empty run unless allowEmpty). */
  finish(stream: Stream, runId: string, opts: { allowEmpty?: boolean } = {}): Promise<SyncSummary> {
    return this.sync({ stream, action: "finish", runId, allowEmpty: !!opts.allowEmpty });
  }

  /**
   * Sends a whole stream: everything Voikit had from this connector and you
   * no longer send is removed at the end. Takes an array or an (async)
   * iterable, so large catalogues never sit in memory at once.
   */
  async fullSync(stream: Stream, items: Iterable<Item> | AsyncIterable<Item>, opts: { allowEmpty?: boolean } = {}): Promise<SyncSummary> {
    const runId = await this.start(stream);
    const total = emptySummary(runId);
    let batch: Item[] = [];
    for await (const item of items as AsyncIterable<Item>) {
      batch.push(item);
      if (batch.length === SYNC_BATCH_MAX) {
        add(total, await this.sync({ stream, action: "upsert", runId, items: batch }));
        batch = [];
      }
    }
    if (batch.length) add(total, await this.sync({ stream, action: "upsert", runId, items: batch }));
    const end = await this.finish(stream, runId, { allowEmpty: !!opts.allowEmpty && total.received === 0 });
    total.deleted += Number(end?.deleted) || 0;
    return total;
  }

  /**
   * Store events for the account's CRM (order paid, cart abandoned…): any
   * number, sent 100 at a time. The same id twice is acted on once, so
   * sending again after a failure is safe.
   */
  async events(events: StoreEvent[]): Promise<EventsSummary> {
    const total: EventsSummary = { received: 0, accepted: 0, duplicate: 0, skipped: 0, failed: 0, errors: [] };
    for (const part of chunks(events, EVENTS_BATCH_MAX)) {
      const r = await this.request<EventsSummary>("POST", "/events", { events: part });
      total.received += Number(r?.received) || 0;
      total.accepted += Number(r?.accepted) || 0;
      total.duplicate += Number(r?.duplicate) || 0;
      total.skipped += Number(r?.skipped) || 0;
      total.failed += Number(r?.failed) || 0;
      total.errors.push(...(r?.errors || []).slice(0, Math.max(0, 50 - total.errors.length)));
    }
    return total;
  }

  /** Disconnects from your side; what was synced stays in Voikit as ordinary items. */
  disconnect(): Promise<{ disconnected: boolean }> {
    return this.request<{ disconnected: boolean }>("POST", "/disconnect", {});
  }
}

// ── live questions: Voikit → you ────────────────────────────────────────────

export interface OperationContext {
  /** E.164, e.g. +989121234567 */
  phone: string | null;
  /** verified: the channel or an SMS code proved it · contact: on the customer's record · stated: typed now */
  phoneSource: "verified" | "contact" | "stated" | null;
  channel: string | null;
  language: string | null;
}

export interface OperationRequest {
  op: string;
  params: Record<string, string>;
  context: OperationContext;
}

export type OperationReply = { ok: true; data?: unknown; text?: string } | { ok: false; message: string };
export type OperationHandler = (params: Record<string, string>, context: OperationContext) => Promise<OperationReply> | OperationReply;

/** Anything that remembers nonces: true the first time one is seen. Use a shared store (Redis SET NX EX 600) when you run several processes. */
export interface NonceStore {
  check(nonce: string): boolean | Promise<boolean>;
}

/** Remembers nonces for twice the signature window, in this process. */
export class NonceCache implements NonceStore {
  private seen = new Map<string, number>();
  private pruned = 0;

  check(nonce: string, now = Date.now()): boolean {
    const keep = SIGNATURE_WINDOW_SECONDS * 2000;
    if (now - this.pruned > 60_000 || this.seen.size > 50_000) {
      this.seen.forEach((t, k) => {
        if (now - t > keep) this.seen.delete(k);
      });
      this.pruned = now;
    }
    const at = this.seen.get(nonce);
    if (at !== undefined && now - at <= keep) return false;
    this.seen.set(nonce, now);
    return true;
  }
}

type HeaderBag = Record<string, string | string[] | undefined> | { get(name: string): string | null };

function header(headers: HeaderBag, name: string): string {
  if (headers && typeof (headers as any).get === "function") return String((headers as any).get(name) ?? "");
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === name) return String((Array.isArray(v) ? v[0] : v) ?? "");
  }
  return "";
}

const sameHex = (want: string, got: string): boolean => {
  const a = Buffer.from(want);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
};

export type VerifyFailure = "missing" | "wrong_connector" | "expired" | "bad_signature" | "replayed";

interface VerifyInput {
  secret: string;
  connectorId?: string;
  method: string;
  /** The path with its query string, exactly as it arrived. */
  path: string;
  /** The raw body, before any JSON parsing. */
  body: string | Buffer | Uint8Array;
  headers: HeaderBag;
  /** Unix milliseconds (tests). */
  now?: number;
}

function verifyUnsigned(o: VerifyInput): { ok: true; nonce: string } | { ok: false; reason: VerifyFailure } {
  const ts = header(o.headers, "x-voikit-timestamp");
  const nonce = header(o.headers, "x-voikit-nonce");
  const sig = header(o.headers, "x-voikit-signature");
  if (!/^\d{1,12}$/.test(ts) || !/^[a-f0-9]{16,64}$/.test(nonce) || !sig.startsWith("v1=")) return { ok: false, reason: "missing" };
  if (o.connectorId && header(o.headers, "x-voikit-connector") !== o.connectorId) return { ok: false, reason: "wrong_connector" };
  if (Math.abs((o.now ?? Date.now()) / 1000 - Number(ts)) > SIGNATURE_WINDOW_SECONDS) return { ok: false, reason: "expired" };
  const bodyHash = createHash("sha256").update(o.body).digest("hex");
  const want = createHmac("sha256", o.secret).update(`v1:${ts}:${nonce}:${o.method.toUpperCase()}:${o.path}:${bodyHash}`).digest("hex");
  if (!sameHex(want, sig.slice(3))) return { ok: false, reason: "bad_signature" };
  return { ok: true, nonce };
}

/**
 * Checks a live question: connector id, time window, HMAC-SHA256 over
 * "v1:<ts>:<nonce>:<METHOD>:<path with query>:<sha256 hex of body>", and
 * (with `nonces`) that it was not seen before. `path` and `body` must be
 * exactly what arrived (the raw body, before any JSON parsing).
 * With a nonce store that answers asynchronously use verifyRequestAsync().
 */
export function verifyRequest(opts: VerifyInput & { nonces?: { check(nonce: string): boolean } }): { ok: true } | { ok: false; reason: VerifyFailure } {
  const v = verifyUnsigned(opts);
  if (!v.ok) return v;
  if (opts.nonces && !opts.nonces.check(v.nonce)) return { ok: false, reason: "replayed" };
  return { ok: true };
}

/** verifyRequest() for a nonce store that answers with a promise (Redis, a database). */
export async function verifyRequestAsync(opts: VerifyInput & { nonces?: NonceStore }): Promise<{ ok: true } | { ok: false; reason: VerifyFailure }> {
  const v = verifyUnsigned(opts);
  if (!v.ok) return v;
  if (opts.nonces && !(await opts.nonces.check(v.nonce))) return { ok: false, reason: "replayed" };
  return { ok: true };
}

/** Last 10 digits equal (09…, +98…, 0098… and Persian or Arabic digits all compare). Use it before telling anything about one customer. */
export function samePhone(a: unknown, b: unknown): boolean {
  const d = (v: unknown) =>
    String(v ?? "")
      .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
      .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
      .replace(/\D/g, "");
  const x = d(a);
  const y = d(b);
  return x.length >= 10 && y.length >= 10 && x.slice(-10) === y.slice(-10);
}

export interface OperationsOptions {
  /** credentials.signingSecret */
  secret: string;
  /** credentials.connectorId */
  connectorId: string;
  /** One function per operation key of your manifest. */
  operations: Record<string, OperationHandler>;
  /** Default: a NonceCache of this process. */
  nonces?: NonceStore;
  /** Told about anything that went wrong on your side (default: console.error). */
  onError?: (error: unknown) => void;
}

/**
 * Verifies and answers one live question, whatever the framework: give it
 * the method, the path with its query, the headers and the raw body; send
 * back `status` and `body` as JSON. Also answers Voikit's connection test
 * (`POST <endpoint>/ping`).
 */
export async function handleOperation(
  opts: OperationsOptions & { method: string; path: string; headers: HeaderBag; body: string | Buffer | Uint8Array; now?: number },
): Promise<{ status: number; body: OperationReply | { ok: true; sdk: string } }> {
  if (String(opts.method).toUpperCase() !== "POST") return { status: 405, body: { ok: false, message: "POST only" } };
  const v = await verifyRequestAsync({ secret: opts.secret, connectorId: opts.connectorId, method: "POST", path: opts.path, body: opts.body, headers: opts.headers, nonces: opts.nonces, now: opts.now });
  if (!v.ok) return { status: 401, body: { ok: false, message: v.reason } };
  let parsed: OperationRequest;
  try {
    parsed = JSON.parse(typeof opts.body === "string" ? opts.body : Buffer.from(opts.body).toString("utf8"));
  } catch {
    return { status: 400, body: { ok: false, message: "not JSON" } };
  }
  if (!parsed || typeof parsed !== "object") return { status: 400, body: { ok: false, message: "not JSON" } };
  if (parsed.op === "ping") return { status: 200, body: { ok: true, sdk: SDK_VERSION } };
  const fn = Object.prototype.hasOwnProperty.call(opts.operations, parsed.op) ? opts.operations[parsed.op] : undefined;
  if (typeof fn !== "function") return { status: 200, body: { ok: false, message: "This question is not defined here." } };
  try {
    const c: Partial<OperationContext> = parsed.context && typeof parsed.context === "object" ? parsed.context : {};
    const context: OperationContext = { phone: c.phone ?? null, phoneSource: c.phoneSource ?? null, channel: c.channel ?? null, language: c.language ?? null };
    const reply = await fn(parsed.params || {}, context);
    if (!reply || typeof reply !== "object" || typeof (reply as any).ok !== "boolean") throw new Error(`Operation "${parsed.op}" must return { ok: true, … } or { ok: false, message }.`);
    return { status: 200, body: reply };
  } catch (e) {
    (opts.onError || defaultOnError)(e);
    return { status: 500, body: { ok: false, message: "The site could not answer." } };
  }
}

const defaultOnError = (e: unknown) => console.error("[voikit-connector]", e);

type NodeRequest = IncomingMessage & { originalUrl?: string; body?: unknown; rawBody?: Buffer | string };

async function rawBody(req: NodeRequest): Promise<string | Buffer> {
  if (Buffer.isBuffer(req.rawBody) || typeof req.rawBody === "string") return req.rawBody;
  if (Buffer.isBuffer(req.body) || typeof req.body === "string") return req.body;
  if (req.body && typeof req.body === "object") {
    throw new Error("The body was already parsed as JSON, so the signature cannot be checked. Mount this handler before express.json(), or keep the raw body: express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }).");
  }
  const parts: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    size += b.length;
    if (size > 1_048_576) throw new Error("The body is larger than 1 MB.");
    parts.push(b);
  }
  return Buffer.concat(parts);
}

/**
 * A (req, res) handler for Node's http server or Express: answers
 * POST <endpoint>/ping and POST <endpoint>/ops/<key> from `operations`,
 * after verifying the signature. Mount it at your manifest's endpoint path.
 * `path`: what Voikit called, when a proxy in front of you rewrites the URL.
 */
export function createOperationsHandler(opts: OperationsOptions & { path?: (req: IncomingMessage) => string }) {
  const nonces = opts.nonces || new NonceCache();
  const onError = opts.onError || defaultOnError;
  return async (req: NodeRequest, res: ServerResponse): Promise<void> => {
    const send = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method !== "POST") return send(405, { ok: false, message: "POST only" });
      const path = opts.path ? opts.path(req) : req.originalUrl || req.url || "/";
      const out = await handleOperation({ ...opts, nonces, onError, method: "POST", path, headers: req.headers, body: await rawBody(req) });
      return send(out.status, out.body);
    } catch (e) {
      onError(e);
      return send(500, { ok: false, message: "The site could not answer." });
    }
  };
}

/**
 * The same for runtimes that speak the Fetch API (Next.js route handlers,
 * Hono, Bun, Deno, Cloudflare Workers): (Request) → Promise<Response>.
 */
export function createFetchHandler(opts: OperationsOptions & { path?: (request: Request) => string }) {
  const nonces = opts.nonces || new NonceCache();
  const onError = opts.onError || defaultOnError;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
  return async (request: Request): Promise<Response> => {
    try {
      if (request.method !== "POST") return json(405, { ok: false, message: "POST only" });
      const u = new URL(request.url);
      const path = opts.path ? opts.path(request) : `${u.pathname}${u.search}`;
      const out = await handleOperation({ ...opts, nonces, onError, method: "POST", path, headers: request.headers, body: Buffer.from(await request.arrayBuffer()) });
      return json(out.status, out.body);
    } catch (e) {
      onError(e);
      return json(500, { ok: false, message: "The site could not answer." });
    }
  };
}

// ── webhooks: Voikit tells you something happened ───────────────────────────

export type WebhookResult =
  | { ok: true; event: string | null; id: string | null; attempt: number | null; test: boolean }
  | { ok: false; reason: "missing" | "expired" | "bad_signature" };

/**
 * Checks a webhook Voikit sent you (Tools › Connections, or /api/v1/webhooks):
 * `X-Voikit-Signature: t=<unix>,v1=<hex>` with v1 = HMAC-SHA256(secret,
 * "<t>.<raw body>"). While a secret is being rotated there are two v1 values;
 * either is accepted, and you may pass both of your secrets. A `t` more than
 * `toleranceSeconds` (default 300) away is refused. Drop duplicates yourself
 * with the returned `id` (the same on every retry).
 */
export function verifyWebhook(opts: {
  secret: string | string[];
  /** The raw body, before any JSON parsing. */
  body: string | Buffer | Uint8Array;
  headers: HeaderBag;
  toleranceSeconds?: number;
  /** Unix milliseconds (tests). */
  now?: number;
}): WebhookResult {
  const sig = header(opts.headers, "x-voikit-signature");
  const secrets = (Array.isArray(opts.secret) ? opts.secret : [opts.secret]).filter(Boolean);
  let t = "";
  const given: string[] = [];
  for (const part of sig.split(",")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") given.push(v);
  }
  if (!/^\d{1,12}$/.test(t) || !given.length || !secrets.length) return { ok: false, reason: "missing" };
  const tolerance = opts.toleranceSeconds ?? SIGNATURE_WINDOW_SECONDS;
  if (Math.abs((opts.now ?? Date.now()) / 1000 - Number(t)) > tolerance) return { ok: false, reason: "expired" };
  const body = typeof opts.body === "string" ? Buffer.from(opts.body, "utf8") : Buffer.from(opts.body);
  const good = secrets.some((secret) => {
    const want = createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");
    return given.some((g) => sameHex(want, g));
  });
  if (!good) return { ok: false, reason: "bad_signature" };
  const attempt = Number(header(opts.headers, "x-webhook-attempt"));
  return {
    ok: true,
    event: header(opts.headers, "x-webhook-event") || null,
    id: header(opts.headers, "x-webhook-id") || null,
    attempt: Number.isFinite(attempt) && attempt > 0 ? attempt : null,
    test: header(opts.headers, "x-voikit-test") === "1",
  };
}
