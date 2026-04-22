# Shopify AI Agent (Products + Orders)

A small Node.js API that:

- Reads products and orders from Shopify Admin REST API (`2026-04`)
- Sends that context to Google Gemini
- Returns an AI answer for your operational questions

## 1) Setup

```bash
npm install
```

Create a `.env` file from `.env.example` and fill values:

```env
PORT=3000
SHOPIFY_STORE_DOMAIN=your-store.myshopify.com
SHOPIFY_ADMIN_ACCESS_TOKEN=shpat_xxx
SHOPIFY_API_VERSION=2026-04
GOOGLE_API_KEY=your_google_api_key
DEFAULT_CONTEXT_PAGES=2
MAX_CONTEXT_PAGES=5
```

## 2) Run

```bash
npm run dev
```

or

```bash
npm start
```

Open the UI at:

```text
http://localhost:3000/
```

## 3) Ask the agent

```bash
curl -X POST http://localhost:3000/api/ask \
  -H "Content-Type: application/json" \
  -d "{\"question\":\"What are my top products and latest order statuses?\",\"productLimit\":50,\"orderLimit\":50,\"productPages\":2,\"orderPages\":2}"
```

Request body options:

- `question` (required)
- `productLimit` (optional, per-page, default from API)
- `orderLimit` (optional, per-page, default from API)
- `productPages` (optional, number of pages to fetch, default `DEFAULT_CONTEXT_PAGES`)
- `orderPages` (optional, number of pages to fetch, default `DEFAULT_CONTEXT_PAGES`)

The response includes:

- `contextCounts` (total records passed to AI)
- `contextFetch` (how many pages were fetched per resource)

## 4) Email delivery for post-condition trigger

The app can send a response email after each successful `/api/ask` call.

Provider order:

- `Resend` (if `RESEND_API_KEY` and `RESEND_FROM` are set)
- `SMTP` fallback (if SMTP settings are set)

Example `.env` values:

```env
# Preferred: Resend
RESEND_API_KEY=re_xxx
RESEND_FROM=Shopify AI Agent <onboarding@resend.dev>

# Fallback: SMTP (for example Gmail)
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=you@gmail.com
SMTP_PASS=your_app_password
SMTP_TO=recipient@example.com
```

If email is not configured or fails, the API still returns AI output and includes the reason in `email.reason`.

## 5) Optional webhook endpoint

The app includes:

- `POST /webhooks/orders/create`

If you want signature verification, set:

```env
SHOPIFY_WEBHOOK_SECRET=your_webhook_secret
```

Then create webhook in Shopify admin for:

- Topic: `orders/create`
- Endpoint: your public URL + `/webhooks/orders/create`
- API version: `2026-04`

## Notes

- Keep your API keys private and never commit `.env`.
- This starter pulls recent products/orders (`limit` default 10 each) and uses them as context for Gemini.

## Shopify cursor pagination (page_info)

The Shopify client now supports cursor pagination via `Link` headers.

Example usage in Node.js:

```js
const { createShopifyClient } = require("./src/shopify");

async function run() {
  const client = createShopifyClient();

  const firstOrdersPage = await client.getOrdersPage({ limit: 50 });
  console.log("First page orders:", firstOrdersPage.orders.length);
  console.log("Next cursor:", firstOrdersPage.nextPageInfo);

  if (firstOrdersPage.nextPageInfo) {
    const secondOrdersPage = await client.getOrdersPage({
      limit: 50,
      pageInfo: firstOrdersPage.nextPageInfo
    });
    console.log("Second page orders:", secondOrdersPage.orders.length);
  }
}

run().catch(console.error);
```

Available methods:

- `client.getProductsPage({ limit, pageInfo, status })`
- `client.getOrdersPage({ limit, pageInfo, status, fields })`

Both methods return:

- `nextPageInfo`
- `previousPageInfo`
- mapped data array (`products` or `orders`)
