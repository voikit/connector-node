<div dir="rtl">

# ‎@voikit/connector

هر فروشگاه، CMS، CRM یا نرم‌افزار اختصاصی را به [ویکیت](https://voikit.com) (مرکز تماس و گفتگوی هوشمند) وصل کنید:

- **همگام‌سازی دانش:** محصولات، پرسش‌های متداول و صفحه‌ها همیشه در دانش دستیار هوشمند به‌روز می‌مانند.
- **استعلام زنده:** دستیار وضعیت سفارش یا موجودی را از سیستم *خود شما* می‌پرسد؛ امضاشده، و موبایل مشتری را ویکیت از گفتگو می‌گیرد، نه هوش مصنوعی.
- **رویدادهای فروشگاه:** به CRM حساب خبر بدهید که سفارش پرداخت شد یا سبد رها شد؛ پیگیری خودکار شروع می‌شود.
- **وب‌هوک:** درستیِ چیزی را که ویکیت برایتان می‌فرستد بررسی کنید (پایان تماس، خلاصهٔ تماس، نوبت، فرم، تغییرات CRM).

‏Node 18 به بالا، بدون وابستگی، ESM و CommonJS، با تایپ‌های TypeScript. همین پروتکل برای PHP ‏(`voikit/connector`) و Python ‏(`voikit-connector`) هم هست؛ برای وردپرس/ووکامرس افزونهٔ **Voikit Connect** را نصب کنید.

</div>

```bash
npm install @voikit/connector
```

<div dir="rtl">

## ۱. اتصال (فقط یک بار)

در پنل ویکیت: **کسب‌وکار من ← بانک اطلاعات ← افزودن دانش ← سیستم خودم** و یک کد اتصال بسازید (۸ رقم، ۱۰ دقیقه، یک‌بارمصرف).

</div>

```js
import { pair } from "@voikit/connector";

const creds = await pair({
  host: "https://voikit.com",            // داخل ایران؛ خارج از ایران https://voikit.ai
  code: "1234-5678",
  siteUrl: "https://shop.example.com",
  manifest: {
    endpoint: "https://shop.example.com/voikit",   // نشانی استعلام‌های زنده (روی همان دامنهٔ siteUrl)
    streams: ["products", "faq", "pages"],
    events: ["order.paid", "order.shipped", "cart.abandoned"],
    operations: [{
      key: "order_status", title: "وضعیت سفارش", path: "/ops/order_status",
      params: [
        { name: "order_id", label: "شمارهٔ سفارش", pattern: "^\\d{1,12}$" },
        { name: "phone", from: "context:phone" },   // ویکیت پر می‌کند، نه هوش مصنوعی
      ],
    }],
  },
});
// { host, connectorId, apiKey, signingSecret } را رمزگذاری‌شده نگه دارید؛ دوباره نشان داده نمی‌شود.
```

<div dir="rtl">

## ۲. همگام‌سازی

</div>

```js
import { VoikitConnector } from "@voikit/connector";

const voikit = new VoikitConnector(creds);

await voikit.fullSync("products", allProducts());   // همه؛ هر چه نفرستید از دانش برداشته می‌شود
await voikit.upsert("products", [{ id: "11", name: "کفش دویدن", price: 1200000, inStock: true }]);
await voikit.remove("products", ["12"]);

const hb = await voikit.heartbeat({ stats: { products: 420 } });   // هر چند دقیقه
if (hb.command === "full_sync") await voikit.fullSync("products", allProducts());
```

<div dir="rtl">

- شناسه‌ها مال خودتان است (حرف، رقم و `. _ - : / @`، تا ۱۲۰ نویسه). موردِ بدون تغییر دوباره ذخیره نمی‌شود.
- `status` غیر از `publish`/`active` یا `visible: false` یعنی حذف از دانش.
- `overLimit` تعداد محصولاتی است که در سقف پلن حساب جا نشده‌اند؛ مهم‌ترها را اول بفرستید.
- همگام‌سازی کاملی که در یک اجرا تمام نمی‌شود: `start()` ← چند `upsert(…, runId)` ← `finish()`.

## ۳. رویدادهای فروشگاه (برای CRM)

</div>

```js
await voikit.events([{
  id: "order-1042-paid",                 // ثابت: یک اتفاق همیشه یک شناسه دارد
  type: "order.paid",
  customer: { phone: "09121234567", name: "سارا" },
  data: { orderCode: "DLC-1042", total: 1850000, currency: "IRT" },
}]);
```

<div dir="rtl">

انواع: `order.created`، `order.paid`، `order.shipped`، `order.delivered`، `order.cancelled`، `cart.abandoned`، `customer.created`. یک شناسه دو بار اثر نمی‌کند، پس ارسال دوباره بعد از خطا بی‌خطر است. نشانی، ایمیل یا اطلاعات پرداخت نفرستید.

## ۴. پاسخ به استعلام زنده

</div>

```js
import express from "express";
import { createOperationsHandler, samePhone } from "@voikit/connector";

const app = express();
// پیش از express.json(): امضا روی بدنهٔ خام است.
app.use("/voikit", createOperationsHandler({
  secret: creds.signingSecret,
  connectorId: creds.connectorId,
  operations: {
    async order_status({ order_id }, context) {
      const order = await db.orders.find(order_id);
      // «پیدا نشد» و «مال شما نیست» یک جواب دارند.
      if (!order || !samePhone(order.phone, context.phone)) return { ok: false, message: "سفارشی با این شماره و موبایل پیدا نشد." };
      return { ok: true, data: { status: order.status }, text: `سفارش ${order.id}: ${order.statusLabel}` };
    },
  },
}));
```

<div dir="rtl">

- شناسهٔ اتصال، امضا، پنجرهٔ ۳۰۰ ثانیه و تکراری نبودن nonce بررسی می‌شود و به «آزمایش اتصال» پنل (`/ping`) هم جواب می‌دهد.
- ‏Next.js / Hono / Bun / Deno: ‏`createFetchHandler(…)`؛ هر چارچوب دیگر: `handleOperation(…)`.
- چند پردازه دارید؟ یک `nonces` مشترک (Redis با `SET NX EX 600`) بدهید.
- `phoneSource` برابر `stated` چیزی را ثابت نمی‌کند: فقط همراه شمارهٔ سفارش جواب دهید و فهرست سفارش‌های یک شماره را فقط برای `verified` بگویید.

## ۵. بررسی وب‌هوک‌های ویکیت

</div>

```js
import { verifyWebhook } from "@voikit/connector";

app.post("/hooks/voikit", express.raw({ type: "application/json" }), (req, res) => {
  const hook = verifyWebhook({ secret: process.env.VOIKIT_WEBHOOK_SECRET, body: req.body, headers: req.headers });
  if (!hook.ok) return res.status(401).end();
  if (alreadyHandled(hook.id)) return res.status(200).end();   // در هر تلاش دوباره همان شناسه می‌آید
  queue.add(JSON.parse(req.body));
  res.status(200).end();                                        // سریع جواب دهید
});
```

<div dir="rtl">

## خطاها

هر خطا یک `VoikitError` است با `status`، `code`، `message`، `retryAfter` و `requestId` (برای پشتیبانی). خطای شبکه، timeout، ‏429 و ‏5xx خودکار دوباره تلاش می‌شوند.

| کد | یعنی | چه کنم |
|---|---|---|
| `INVALID_CODE` | کد اتصال اشتباه، مصرف‌شده یا منقضی | از پنل کد تازه بگیرید |
| `SITE_MISMATCH` | کد برای سایت دیگری ساخته شده | برای همین سایت کد بسازید |
| `PLAN_FEATURE` / `LIMIT` | در پلن نیست یا سقف اتصال پر است | مالک پلن را ارتقا دهد |
| `PAUSED` | مالک اتصال را متوقف کرده | صبر کنید؛ heartbeat خبر می‌دهد |
| `REVOKED` | اتصال در ویکیت قطع شده | دوباره با کد تازه وصل شوید |
| `RUN_NOT_FOUND` | همگام‌سازی کامل باز نیست | دوباره `start()` |
| `TIMEOUT` / `NETWORK` | جواب نیامد / در دسترس نبود | صف را نگه دارید و بعداً بفرستید |

## امنیت

- کلید فقط همین اتصال را همگام می‌کند (`connector:sync`) و به هیچ چیز دیگر حساب دسترسی ندارد.
- `apiKey` و `signingSecret` را در متغیر محیطی یا مخزن رمز نگه دارید، نه در کد و نه در مرورگر.
- پیش از اعتماد به هر درخواست امضا را بررسی کنید و پیش از گفتن هر چیزی دربارهٔ یک مشتری، موبایل را با `samePhone()` مقایسه کنید.

مرجع کامل: `https://voikit.com/api/docs?lang=fa` (بخش «اتصال سایت و فروشگاه»).

</div>
