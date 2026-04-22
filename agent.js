const { GoogleGenerativeAI } = require("@google/generative-ai");

const DEFAULT_MODEL_RETRIES = 1;
const DEFAULT_RETRY_CAP_MS = 12000;
const DEFAULT_TOTAL_BUDGET_MS = 15000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePositiveInt(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function isRetriableGeminiError(message) {
  const text = String(message || "").toLowerCase();
  return (
    text.includes("429") ||
    text.includes("503") ||
    text.includes("quota") ||
    text.includes("resource_exhausted") ||
    text.includes("service unavailable") ||
    text.includes("unavailable") ||
    text.includes("too many requests")
  );
}

function parseRetryDelayMs(message) {
  const text = String(message || "");

  // Matches patterns like "retryDelay":"37s"
  const delayInSecondsJson = text.match(/retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (delayInSecondsJson) {
    return Math.ceil(Number(delayInSecondsJson[1]) * 1000);
  }

  // Matches patterns like "Please retry in 37.2s"
  const delayInSecondsText = text.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (delayInSecondsText) {
    return Math.ceil(Number(delayInSecondsText[1]) * 1000);
  }

  return null;
}

function buildContext(products, orders) {
  const maxProducts = normalizePositiveInt(process.env.AI_CONTEXT_PRODUCTS, 60);
  const maxOrders = normalizePositiveInt(process.env.AI_CONTEXT_ORDERS, 60);

  const compactProducts = products.slice(0, maxProducts).map((p) => ({
    id: p.id,
    title: p.title,
    vendor: p.vendor,
    status: p.status,
    variants: (p.variants || []).slice(0, 8).map((v) => ({
      title: v.title,
      sku: v.sku,
      price: v.price,
      inventory_quantity: v.inventory_quantity
    }))
  }));

  const compactOrders = orders.slice(0, maxOrders).map((o) => ({
    id: o.id,
    name: o.name,
    created_at: o.created_at,
    financial_status: o.financial_status,
    fulfillment_status: o.fulfillment_status,
    current_total_price: o.current_total_price,
    currency: o.currency,
    customer_email: o.customer?.email || null,
    line_items: (o.line_items || []).slice(0, 10).map((li) => ({
      title: li.title,
      quantity: li.quantity,
      price: li.price,
      sku: li.sku
    }))
  }));

  return {
    products: compactProducts,
    orders: compactOrders,
    contextMeta: {
      productsIncluded: compactProducts.length,
      productsAvailable: products.length,
      ordersIncluded: compactOrders.length,
      ordersAvailable: orders.length
    }
  };
}

function buildFallbackResponse(question, products, orders, failures) {
  const summary = generateMockResponse(question, products, orders);
  const headline =
    "Gemini is temporarily unavailable due to quota or high demand. Returning a local fallback summary:";
  const failurePreview = failures.slice(0, 2).join(" | ");
  return `${headline}\n\n${summary}\n\nProvider details: ${failurePreview}`;
}

function buildSystemPrompt() {
  return [
    "You are a Shopify operations AI assistant.",
    "Use only the provided Shopify data context to answer.",
    "If information is missing, clearly say what is missing.",
    "Keep answers concise and action-oriented.",
    "When discussing orders, include order name and current status.",
    "When discussing products, mention title, SKU, price, and inventory when available."
  ].join(" ");
}

function generateMockResponse(question, products, orders) {
  const lowerQuestion = question.toLowerCase();
  
  if (lowerQuestion.includes("product")) {
    const count = products.length;
    const titles = products.slice(0, 3).map(p => p.title).join(", ");
    return `You have ${count} active products. Some of your top products include: ${titles}. You can view detailed inventory and pricing information for each product in the Shopify admin.`;
  }
  
  if (lowerQuestion.includes("order")) {
    const count = orders.length;
    if (count === 0) {
      return "No orders found in the recent data. Check your store for new orders or adjust the page limits.";
    }
    const statuses = orders.slice(0, 2).map(o => `${o.name}: ${o.financial_status}`).join(", ");
    return `You have ${count} recent orders. Here's a sample: ${statuses}. Review order details for fulfillment and payment status updates.`;
  }
  
  if (lowerQuestion.includes("inventory")) {
    const lowInventory = products.filter(p => p.variants?.some(v => v.inventory_quantity < 10));
    if (lowInventory.length > 0) {
      return `${lowInventory.length} products are running low on inventory (under 10 units). Consider restocking: ${lowInventory.slice(0, 2).map(p => p.title).join(", ")}.`;
    }
    return "All your products have healthy inventory levels.";
  }
  
  if (lowerQuestion.includes("price")) {
    const withPrices = products.filter(p => p.variants?.some(v => v.price));
    if (withPrices.length > 0) {
      const sample = withPrices[0];
      return `Your products range in price based on variants. For example, ${sample.title} has variants priced at ${sample.variants.map(v => `$${v.price}`).join(", ")}.`;
    }
    return "Price information is available in your product catalog.";
  }
  
  const productSummary = `${products.length} products`;
  const orderSummary = `${orders.length} orders`;
  return `Demo Mode: Showing data summary - ${productSummary}, ${orderSummary}. This is a simulated response. Deploy a real Google API key for AI-powered insights.`;
}

async function askGemini({ question, products, orders }) {
  const demoMode = process.env.DEMO_MODE === "true";
  
  if (demoMode) {
    return {
      answer: generateMockResponse(question, products, orders),
      ai: {
        source: "demo",
        model: "mock",
        fallback: false
      }
    };
  }
  
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error("Missing GOOGLE_API_KEY in environment.");
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const failOpen = process.env.GEMINI_FAIL_OPEN !== "false";
  const modelRetries = normalizePositiveInt(process.env.GEMINI_MODEL_RETRIES, DEFAULT_MODEL_RETRIES);
  const retryCapMs = normalizePositiveInt(process.env.GEMINI_RETRY_CAP_MS, DEFAULT_RETRY_CAP_MS);
  const totalBudgetMs = normalizePositiveInt(
    process.env.GEMINI_TOTAL_BUDGET_MS,
    DEFAULT_TOTAL_BUDGET_MS
  );
  const startedAt = Date.now();

  // Try currently available models first.
  const modelNames = [
    "gemini-2.5-flash",
    "gemini-2.0-flash",
    "gemini-2.5-pro",
    "gemini-2.0-flash-lite"
  ];
  const errorsByModel = [];

  const prompt = [
    buildSystemPrompt(),
    "",
    "Shopify data context:",
    JSON.stringify(buildContext(products, orders), null, 2),
    "",
    `User question: ${question}`
  ].join("\n");

  for (const modelName of modelNames) {
    if (Date.now() - startedAt >= totalBudgetMs) {
      errorsByModel.push(`timeout: total Gemini budget exceeded (${totalBudgetMs}ms)`);
      break;
    }

    for (let attempt = 0; attempt <= modelRetries; attempt += 1) {
      if (Date.now() - startedAt >= totalBudgetMs) {
        errorsByModel.push(`timeout: total Gemini budget exceeded (${totalBudgetMs}ms)`);
        break;
      }

      try {
        const model = genAI.getGenerativeModel({ model: modelName });
        const result = await model.generateContent(prompt);
        return {
          answer: result.response.text(),
          ai: {
            source: "gemini",
            model: modelName,
            fallback: false
          }
        };
      } catch (error) {
        const message = error?.message || "Unknown error";
        const attemptLabel = `attempt ${attempt + 1}/${modelRetries + 1}`;
        errorsByModel.push(`${modelName} (${attemptLabel}): ${message}`);

        const isRetriable = isRetriableGeminiError(message);
        const hasRetriesLeft = attempt < modelRetries;

        if (!isRetriable || !hasRetriesLeft) {
          break;
        }

        const parsedDelay = parseRetryDelayMs(message);
        const fallbackDelay = Math.min(1200 * (attempt + 1), retryCapMs);
        const remainingBudget = totalBudgetMs - (Date.now() - startedAt);
        if (remainingBudget <= 0) {
          errorsByModel.push(`timeout: total Gemini budget exceeded (${totalBudgetMs}ms)`);
          break;
        }

        const waitMs = Math.min(parsedDelay || fallbackDelay, retryCapMs, remainingBudget);
        await sleep(waitMs);
      }
    }
  }

  if (failOpen) {
    return {
      answer: buildFallbackResponse(question, products, orders, errorsByModel),
      ai: {
        source: "fallback",
        model: "local-summary",
        fallback: true
      }
    };
  }

  throw new Error(
    `All Gemini models unavailable for your API key. Tried: ${errorsByModel.join(" | ")}. ` +
    `Verify your GOOGLE_API_KEY has access to generative models at https://ai.google.dev`
  );
}

module.exports = {
  askGemini
};
