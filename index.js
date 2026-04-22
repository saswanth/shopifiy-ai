require("dotenv").config();

const crypto = require("crypto");
const path = require("path");
const fs = require("fs/promises");
const express = require("express");
const ExcelJS = require("exceljs");
const { createShopifyClient } = require("./shopify");
const { askGemini } = require("./agent");
const { sendResponseEmail, sendHelpDeskConfirmationEmail } = require("./mailer");

const MIN_AGE = Number(process.env.MIN_AGE || 18);
const helpDeskTickets = [];
const HELP_DESK_MAX_TICKETS = 500;
const HELP_DESK_DATA_FILE = path.join(__dirname, "..", "data", "helpdesk-tickets.json");

let helpDeskWriteChain = Promise.resolve();

const app = express();
const port = Number(process.env.PORT || 3000);
const DEFAULT_CONTEXT_PAGES = Number(process.env.DEFAULT_CONTEXT_PAGES || 2);
const MAX_CONTEXT_PAGES = Number(process.env.MAX_CONTEXT_PAGES || 5);

function normalizeInt(value, fallback, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(parsed), max);
}

async function loadHelpDeskTicketsFromDisk() {
  try {
    const raw = await fs.readFile(HELP_DESK_DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return;
    }

    helpDeskTickets.length = 0;
    for (const ticket of parsed.slice(0, HELP_DESK_MAX_TICKETS)) {
      if (!ticket || typeof ticket !== "object") {
        continue;
      }
      helpDeskTickets.push(ticket);
    }
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

async function persistHelpDeskTicketsToDisk() {
  helpDeskWriteChain = helpDeskWriteChain.then(async () => {
    await fs.mkdir(path.dirname(HELP_DESK_DATA_FILE), { recursive: true });
    await fs.writeFile(
      HELP_DESK_DATA_FILE,
      JSON.stringify(helpDeskTickets.slice(0, HELP_DESK_MAX_TICKETS), null, 2),
      "utf8"
    );
  });

  return helpDeskWriteChain;
}

function toMoneyNumber(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return parsed;
}

function parseIsoDateOnly(value) {
  if (!value) {
    return null;
  }
  const raw = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return null;
  }
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed;
}

function addUtcDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function deriveDateRangeFilter(source) {
  const now = new Date();
  const windowDays = normalizeInt(source?.windowDays, 0, 365);

  if (windowDays > 0) {
    const endDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const startDate = addUtcDays(endDate, -(windowDays - 1));
    return { startDate, endDate, mode: `last_${windowDays}_days` };
  }

  const parsedStart = parseIsoDateOnly(source?.startDate);
  const parsedEnd = parseIsoDateOnly(source?.endDate);

  if (!parsedStart && !parsedEnd) {
    return { startDate: null, endDate: null, mode: "all" };
  }

  const startDate = parsedStart || parsedEnd;
  const endDate = parsedEnd || parsedStart;

  if (startDate > endDate) {
    throw new Error("startDate cannot be after endDate");
  }

  return { startDate, endDate, mode: "custom" };
}

function filterOrdersByDateRange(orders, range) {
  if (!range.startDate || !range.endDate) {
    return orders;
  }

  const startMs = range.startDate.getTime();
  const endExclusiveMs = addUtcDays(range.endDate, 1).getTime();

  return orders.filter((order) => {
    const createdAt = new Date(order.created_at || "");
    const createdMs = createdAt.getTime();
    if (Number.isNaN(createdMs)) {
      return false;
    }
    return createdMs >= startMs && createdMs < endExclusiveMs;
  });
}

function filterOrdersBySearch(orders, searchTerm) {
  const q = String(searchTerm || "").trim().toLowerCase();
  if (!q) {
    return orders;
  }

  return orders.filter((order) => {
    const lineItems = Array.isArray(order.line_items) ? order.line_items : [];
    const haystack = [
      order.name,
      order.id,
      order.financial_status,
      order.fulfillment_status,
      order.customer?.email,
      ...lineItems.map((li) => li.title),
      ...lineItems.map((li) => li.sku)
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    return haystack.includes(q);
  });
}

function toIsoDateOnly(date) {
  return date ? date.toISOString().slice(0, 10) : null;
}

function buildOrdersAnalytics(orders) {
  const financialStatusCounts = {};
  const fulfillmentStatusCounts = {};
  const currencyTotals = {};
  const ordersByDate = {};
  const revenueByDate = {};
  const customerStats = {};

  let totalRevenue = 0;

  for (const order of orders) {
    const financialStatus = order.financial_status || "unknown";
    const fulfillmentStatus = order.fulfillment_status || "unfulfilled";
    const currency = order.currency || "UNKNOWN";
    const orderValue = toMoneyNumber(order.current_total_price);
    const orderDate = String(order.created_at || "").slice(0, 10) || "unknown";
    const email = order.customer?.email || "guest";

    financialStatusCounts[financialStatus] = (financialStatusCounts[financialStatus] || 0) + 1;
    fulfillmentStatusCounts[fulfillmentStatus] = (fulfillmentStatusCounts[fulfillmentStatus] || 0) + 1;
    currencyTotals[currency] = (currencyTotals[currency] || 0) + orderValue;
    ordersByDate[orderDate] = (ordersByDate[orderDate] || 0) + 1;
    revenueByDate[orderDate] = (revenueByDate[orderDate] || 0) + orderValue;
    totalRevenue += orderValue;

    if (!customerStats[email]) {
      customerStats[email] = { email, orders: 0, revenue: 0 };
    }
    customerStats[email].orders += 1;
    customerStats[email].revenue += orderValue;
  }

  const topCustomers = Object.values(customerStats)
    .map((c) => ({
      email: c.email,
      orders: c.orders,
      revenue: Number(c.revenue.toFixed(2))
    }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 5);

  const totalOrders = orders.length;
  const averageOrderValue = totalOrders > 0 ? Number((totalRevenue / totalOrders).toFixed(2)) : 0;

  return {
    totalOrders,
    totalRevenue: Number(totalRevenue.toFixed(2)),
    averageOrderValue,
    financialStatusCounts,
    fulfillmentStatusCounts,
    currencyTotals: Object.fromEntries(
      Object.entries(currencyTotals).map(([code, amount]) => [code, Number(amount.toFixed(2))])
    ),
    ordersByDate,
    revenueByDate: Object.fromEntries(
      Object.entries(revenueByDate).map(([date, amount]) => [date, Number(amount.toFixed(2))])
    ),
    topCustomers
  };
}

async function getOrdersAnalyticsPayload(source) {
  const orderLimit = Number(source?.orderLimit || 50);
  const orderPages = Number(source?.orderPages || DEFAULT_CONTEXT_PAGES);
  const dateRange = deriveDateRangeFilter(source);

  const shopifyClient = createShopifyClient();
  const orderResult = await fetchAcrossPages(shopifyClient.getOrdersPage, {
    limit: orderLimit,
    pages: orderPages
  });

  const filteredOrders = filterOrdersByDateRange(orderResult.items, dateRange);
  const analytics = buildOrdersAnalytics(filteredOrders);

  return {
    analytics,
    contextFetch: {
      orderPagesFetched: orderResult.pagesFetched,
      ordersFetched: orderResult.items.length,
      ordersAnalyzed: filteredOrders.length
    },
    filters: {
      mode: dateRange.mode,
      startDate: toIsoDateOnly(dateRange.startDate),
      endDate: toIsoDateOnly(dateRange.endDate)
    }
  };
}

async function buildAnalyticsWorkbook(payload) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Shopify AI Agent";
  workbook.created = new Date();

  const overview = workbook.addWorksheet("Overview");
  overview.columns = [
    { header: "Metric", key: "metric", width: 34 },
    { header: "Value", key: "value", width: 42 }
  ];

  overview.addRows([
    { metric: "Filter Mode", value: payload.filters.mode || "all" },
    { metric: "Filter Start Date", value: payload.filters.startDate || "-" },
    { metric: "Filter End Date", value: payload.filters.endDate || "-" },
    { metric: "Orders Fetched", value: payload.contextFetch.ordersFetched },
    { metric: "Orders Analyzed", value: payload.contextFetch.ordersAnalyzed },
    { metric: "Order Pages Fetched", value: payload.contextFetch.orderPagesFetched },
    { metric: "Total Orders", value: payload.analytics.totalOrders },
    { metric: "Total Revenue", value: payload.analytics.totalRevenue },
    { metric: "Average Order Value", value: payload.analytics.averageOrderValue }
  ]);

  const statusSheet = workbook.addWorksheet("Status Breakdown");
  statusSheet.columns = [
    { header: "Type", key: "type", width: 24 },
    { header: "Status", key: "status", width: 26 },
    { header: "Count", key: "count", width: 12 }
  ];

  for (const [status, count] of Object.entries(payload.analytics.financialStatusCounts || {})) {
    statusSheet.addRow({ type: "financial", status, count });
  }
  for (const [status, count] of Object.entries(payload.analytics.fulfillmentStatusCounts || {})) {
    statusSheet.addRow({ type: "fulfillment", status, count });
  }

  const dailySheet = workbook.addWorksheet("Daily Trends");
  dailySheet.columns = [
    { header: "Date", key: "date", width: 18 },
    { header: "Orders", key: "orders", width: 12 },
    { header: "Revenue", key: "revenue", width: 16 }
  ];

  const orderDates = payload.analytics.ordersByDate || {};
  const revenueDates = payload.analytics.revenueByDate || {};
  const allDates = Array.from(new Set([...Object.keys(orderDates), ...Object.keys(revenueDates)])).sort();
  for (const date of allDates) {
    dailySheet.addRow({
      date,
      orders: orderDates[date] || 0,
      revenue: revenueDates[date] || 0
    });
  }

  const customersSheet = workbook.addWorksheet("Top Customers");
  customersSheet.columns = [
    { header: "Email", key: "email", width: 34 },
    { header: "Orders", key: "orders", width: 12 },
    { header: "Revenue", key: "revenue", width: 16 }
  ];
  for (const customer of payload.analytics.topCustomers || []) {
    customersSheet.addRow(customer);
  }

  return workbook;
}

async function getProductsPayload(source) {
  const productLimit = Number(source?.productLimit || 50);
  const productPages = Number(source?.productPages || DEFAULT_CONTEXT_PAGES);

  const shopifyClient = createShopifyClient();
  const productResult = await fetchAcrossPages(shopifyClient.getProductsPage, {
    limit: productLimit,
    pages: productPages
  });

  return {
    products: productResult.items,
    contextFetch: {
      productPagesFetched: productResult.pagesFetched,
      productsFetched: productResult.items.length
    }
  };
}

async function getOrdersPayload(source) {
  const orderLimit = Number(source?.orderLimit || 50);
  const orderPages = Number(source?.orderPages || DEFAULT_CONTEXT_PAGES);
  const dateRange = deriveDateRangeFilter(source);
  const search = source?.q || source?.search || "";

  const shopifyClient = createShopifyClient();
  const orderResult = await fetchAcrossPages(shopifyClient.getOrdersPage, {
    limit: orderLimit,
    pages: orderPages
  });

  const filteredByDate = filterOrdersByDateRange(orderResult.items, dateRange);
  const filteredOrders = filterOrdersBySearch(filteredByDate, search);

  return {
    orders: filteredOrders,
    contextFetch: {
      orderPagesFetched: orderResult.pagesFetched,
      ordersFetched: orderResult.items.length,
      ordersAnalyzed: filteredByDate.length,
      ordersMatched: filteredOrders.length
    },
    filters: {
      mode: dateRange.mode,
      startDate: toIsoDateOnly(dateRange.startDate),
      endDate: toIsoDateOnly(dateRange.endDate),
      search: String(search || "").trim()
    }
  };
}

async function buildProductsWorkbook(payload) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Shopify AI Agent";
  workbook.created = new Date();

  const summary = workbook.addWorksheet("Summary");
  summary.columns = [
    { header: "Metric", key: "metric", width: 32 },
    { header: "Value", key: "value", width: 26 }
  ];
  summary.addRows([
    { metric: "Products Fetched", value: payload.contextFetch.productsFetched },
    { metric: "Product Pages Fetched", value: payload.contextFetch.productPagesFetched }
  ]);

  const productsSheet = workbook.addWorksheet("Products");
  productsSheet.columns = [
    { header: "Product ID", key: "id", width: 16 },
    { header: "Title", key: "title", width: 34 },
    { header: "Vendor", key: "vendor", width: 24 },
    { header: "Type", key: "product_type", width: 18 },
    { header: "Status", key: "status", width: 14 },
    { header: "Variant Count", key: "variantCount", width: 14 },
    { header: "Total Inventory", key: "totalInventory", width: 14 }
  ];

  for (const product of payload.products || []) {
    const variants = Array.isArray(product.variants) ? product.variants : [];
    const totalInventory = variants.reduce((sum, v) => sum + Number(v.inventory_quantity || 0), 0);
    productsSheet.addRow({
      id: product.id,
      title: product.title || "",
      vendor: product.vendor || "",
      product_type: product.product_type || "",
      status: product.status || "",
      variantCount: variants.length,
      totalInventory
    });
  }

  const variantsSheet = workbook.addWorksheet("Variants");
  variantsSheet.columns = [
    { header: "Product ID", key: "productId", width: 16 },
    { header: "Product Title", key: "productTitle", width: 34 },
    { header: "Variant ID", key: "variantId", width: 16 },
    { header: "Variant Title", key: "variantTitle", width: 28 },
    { header: "SKU", key: "sku", width: 20 },
    { header: "Price", key: "price", width: 12 },
    { header: "Inventory Quantity", key: "inventory_quantity", width: 18 }
  ];

  for (const product of payload.products || []) {
    for (const variant of product.variants || []) {
      variantsSheet.addRow({
        productId: product.id,
        productTitle: product.title || "",
        variantId: variant.id,
        variantTitle: variant.title || "",
        sku: variant.sku || "",
        price: variant.price || "",
        inventory_quantity: Number(variant.inventory_quantity || 0)
      });
    }
  }

  return workbook;
}

async function fetchAcrossPages(fetchPageFn, { limit, pages }) {
  const maxPages = normalizeInt(pages, DEFAULT_CONTEXT_PAGES, MAX_CONTEXT_PAGES);
  const perPageLimit = normalizeInt(limit, 50, 250);

  const allItems = [];
  let pageInfo;
  let usedPages = 0;

  while (usedPages < maxPages) {
    const page = await fetchPageFn({ limit: perPageLimit, pageInfo });
    const items = page.products || page.orders || [];
    allItems.push(...items);
    usedPages += 1;

    if (!page.nextPageInfo) {
      break;
    }
    pageInfo = page.nextPageInfo;
  }

  return {
    items: allItems,
    pagesFetched: usedPages
  };
}

app.post("/webhooks/orders/create", express.raw({ type: "application/json" }), (req, res) => {
  // Validate webhook signature when SHOPIFY_WEBHOOK_SECRET is available.
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
  const hmac = req.get("X-Shopify-Hmac-Sha256");

  if (secret && hmac) {
    const digest = crypto
      .createHmac("sha256", secret)
      .update(req.body, "utf8")
      .digest("base64");

    if (digest !== hmac) {
      return res.status(401).send("Invalid webhook signature");
    }
  }

  return res.status(200).send("ok");
});

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "shopify-ai-agent" });
});

app.get("/api/config", (_req, res) => {
  res.json({
    demoMode: process.env.DEMO_MODE === "true"
  });
});

app.get(["/", "/ask"], (_req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});

async function handleAsk(req, res) {
  try {
    const question = (req.body?.question || "").trim();
    const productLimit = Number(req.body?.productLimit || 10);
    const orderLimit = Number(req.body?.orderLimit || 10);
    const productPages = Number(req.body?.productPages || DEFAULT_CONTEXT_PAGES);
    const orderPages = Number(req.body?.orderPages || DEFAULT_CONTEXT_PAGES);
    const age = Number(req.body?.age);
    const email = (req.body?.email || "").trim();

    if (!question) {
      return res.status(400).json({ error: "question is required" });
    }

    // PRE-CONDITION: Age check
    if (!Number.isFinite(age) || age <= 0) {
      return res.status(400).json({ error: "age is required and must be a positive number" });
    }
    if (age < MIN_AGE) {
      return res.status(403).json({
        blocked: true,
        reason: "age_restricted",
        message: `Hey there! 👋 It looks like you're ${age} years old. This assistant is available for users aged ${MIN_AGE} and above. Come back when you're older!`
      });
    }

    const shopifyClient = createShopifyClient();

    const [productResult, orderResult] = await Promise.all([
      fetchAcrossPages(shopifyClient.getProductsPage, {
        limit: productLimit,
        pages: productPages
      }),
      fetchAcrossPages(shopifyClient.getOrdersPage, {
        limit: orderLimit,
        pages: orderPages
      })
    ]);

    const products = productResult.items;
    const orders = orderResult.items;

    const aiResult = await askGemini({ question, products, orders });
    const answer = typeof aiResult === "string" ? aiResult : aiResult?.answer;
    const aiMeta =
      typeof aiResult === "object" && aiResult !== null
        ? aiResult.ai || { source: "unknown", model: "unknown", fallback: false }
        : { source: "unknown", model: "unknown", fallback: false };

    // POST-CONDITION: Trigger email (non-blocking — never fail the response due to mail)
    const mailTarget = email || null;
    const mailResult = await sendResponseEmail({ age, question, answer, to: mailTarget }).catch(
      (err) => ({ skipped: true, reason: err.message })
    );

    return res.json({
      question,
      answer,
      ai: aiMeta,
      contextCounts: {
        products: products.length,
        orders: orders.length
      },
      contextFetch: {
        productPagesFetched: productResult.pagesFetched,
        orderPagesFetched: orderResult.pagesFetched
      },
      email: mailResult
    });
  } catch (error) {
    return res.status(500).json({
      error: "Failed to process question",
      details: error.message
    });
  }
}

async function handleOrdersAnalytics(req, res) {
  try {
    const source = req.method === "GET" ? req.query : req.body;
    const payload = await getOrdersAnalyticsPayload(source);
    return res.json(payload);
  } catch (error) {
    return res.status(500).json({
      error: "Failed to compute order analytics",
      details: error.message
    });
  }
}

async function handleOrdersAnalyticsExcel(req, res) {
  try {
    const source = req.method === "GET" ? req.query : req.body;
    const payload = await getOrdersAnalyticsPayload(source);
    const workbook = await buildAnalyticsWorkbook(payload);
    const fileBuffer = await workbook.xlsx.writeBuffer();

    const dateSuffix = new Date().toISOString().slice(0, 10);
    const fileName = `orders-analytics-${dateSuffix}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename=\"${fileName}\"`);

    return res.send(Buffer.from(fileBuffer));
  } catch (error) {
    return res.status(500).json({
      error: "Failed to export order analytics",
      details: error.message
    });
  }
}

async function handleProductsList(req, res) {
  try {
    const source = req.method === "GET" ? req.query : req.body;
    const payload = await getProductsPayload(source);
    return res.json(payload);
  } catch (error) {
    return res.status(500).json({
      error: "Failed to fetch products",
      details: error.message
    });
  }
}

async function handleOrdersList(req, res) {
  try {
    const source = req.method === "GET" ? req.query : req.body;
    const payload = await getOrdersPayload(source);
    return res.json(payload);
  } catch (error) {
    return res.status(500).json({
      error: "Failed to fetch orders",
      details: error.message
    });
  }
}

function createTicketId() {
  return `HD-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`;
}

async function handleCreateHelpDeskTicket(req, res) {
  try {
    const name = String(req.body?.name || "").trim();
    const email = String(req.body?.email || "").trim();
    const subject = String(req.body?.subject || "").trim();
    const message = String(req.body?.message || "").trim();

    if (!name || !email || !subject || !message) {
      return res.status(400).json({
        error: "name, email, subject, and message are required"
      });
    }

    const ticket = {
      id: createTicketId(),
      name,
      email,
      subject,
      message,
      status: "open",
      createdAt: new Date().toISOString()
    };

    helpDeskTickets.unshift(ticket);
    if (helpDeskTickets.length > HELP_DESK_MAX_TICKETS) {
      helpDeskTickets.length = HELP_DESK_MAX_TICKETS;
    }

    await persistHelpDeskTicketsToDisk();

    const emailResult = await sendHelpDeskConfirmationEmail({ ticket }).catch((error) => ({
      failed: true,
      reason: error.message
    }));

    return res.status(201).json({
      ticket,
      email: emailResult,
      note: "Ticket stored persistently in local data file"
    });
  } catch (error) {
    return res.status(500).json({
      error: "Failed to create help desk ticket",
      details: error.message
    });
  }
}

async function handleListHelpDeskTickets(req, res) {
  try {
    const q = String(req.query?.q || "").trim().toLowerCase();
    const limit = normalizeInt(req.query?.limit, 50, 500);

    const filtered = q
      ? helpDeskTickets.filter((ticket) =>
          [ticket.id, ticket.name, ticket.email, ticket.subject, ticket.message, ticket.status]
            .join(" ")
            .toLowerCase()
            .includes(q)
        )
      : helpDeskTickets;

    return res.json({
      tickets: filtered.slice(0, limit),
      total: filtered.length
    });
  } catch (error) {
    return res.status(500).json({
      error: "Failed to list help desk tickets",
      details: error.message
    });
  }
}

async function handleProductsExcel(req, res) {
  try {
    const source = req.method === "GET" ? req.query : req.body;
    const payload = await getProductsPayload(source);
    const workbook = await buildProductsWorkbook(payload);
    const fileBuffer = await workbook.xlsx.writeBuffer();

    const dateSuffix = new Date().toISOString().slice(0, 10);
    const fileName = `products-inventory-${dateSuffix}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename=\"${fileName}\"`);

    return res.send(Buffer.from(fileBuffer));
  } catch (error) {
    return res.status(500).json({
      error: "Failed to export products",
      details: error.message
    });
  }
}

app.post("/api/ask", handleAsk);
app.post("/ask", handleAsk);
app.get("/api/orders/analytics", handleOrdersAnalytics);
app.post("/api/orders/analytics", handleOrdersAnalytics);
app.get("/api/orders/analytics/export.xlsx", handleOrdersAnalyticsExcel);
app.post("/api/orders/analytics/export.xlsx", handleOrdersAnalyticsExcel);
app.get("/api/products", handleProductsList);
app.post("/api/products", handleProductsList);
app.get("/api/products/export.xlsx", handleProductsExcel);
app.post("/api/products/export.xlsx", handleProductsExcel);
app.get("/api/orders", handleOrdersList);
app.post("/api/orders", handleOrdersList);
app.post("/api/helpdesk/tickets", handleCreateHelpDeskTicket);
app.get("/api/helpdesk/tickets", handleListHelpDeskTickets);

async function bootstrap() {
  await loadHelpDeskTicketsFromDisk();

  app.listen(port, () => {
    console.log(`Shopify AI Agent listening on http://localhost:${port}`);
  });
}

bootstrap().catch((error) => {
  console.error("Failed to start server:", error.message);
  process.exit(1);
});
