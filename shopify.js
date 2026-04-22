const DEFAULT_API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-04";
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_RETRIES = 2;

function assertRequired(value, envName) {
  if (!value || !String(value).trim()) {
    throw new Error(`Missing ${envName} in environment.`);
  }
}

function normalizeStoreDomain(storeDomain) {
  return String(storeDomain).replace(/^https?:\/\//, "").replace(/\/$/, "");
}

function validateStoreDomain(storeDomain) {
  if (storeDomain === "your-store.myshopify.com") {
    throw new Error(
      "SHOPIFY_STORE_DOMAIN is still set to the placeholder value. Update it in .env to your real store domain."
    );
  }
}

function normalizeLimit(limit, fallback = 10, max = 250) {
  const parsed = Number(limit);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(parsed), max);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractPageInfoFromLinkHeader(linkHeader, rel) {
  if (!linkHeader) {
    return null;
  }

  const segments = String(linkHeader).split(",");
  for (const segment of segments) {
    const [rawUrlPart, ...rawMetaParts] = segment.split(";");
    if (!rawUrlPart || rawMetaParts.length === 0) {
      continue;
    }

    const meta = rawMetaParts.join(";");
    if (!meta.includes(`rel="${rel}"`)) {
      continue;
    }

    const match = rawUrlPart.trim().match(/^<(.+)>$/);
    if (!match) {
      continue;
    }

    try {
      const parsedUrl = new URL(match[1]);
      return parsedUrl.searchParams.get("page_info");
    } catch {
      return null;
    }
  }

  return null;
}

function getPaginationFromLinkHeader(linkHeader) {
  return {
    nextPageInfo: extractPageInfoFromLinkHeader(linkHeader, "next"),
    previousPageInfo: extractPageInfoFromLinkHeader(linkHeader, "previous")
  };
}

function mapProduct(p) {
  return {
    id: p.id,
    title: p.title,
    vendor: p.vendor,
    product_type: p.product_type,
    status: p.status,
    variants: (p.variants || []).map((v) => ({
      id: v.id,
      title: v.title,
      sku: v.sku,
      price: v.price,
      inventory_quantity: v.inventory_quantity
    }))
  };
}

function mapOrder(o) {
  return {
    id: o.id,
    name: o.name,
    created_at: o.created_at,
    financial_status: o.financial_status,
    fulfillment_status: o.fulfillment_status,
    current_total_price: o.current_total_price,
    currency: o.currency,
    customer: o.customer
      ? {
          first_name: o.customer.first_name,
          last_name: o.customer.last_name,
          email: o.customer.email
        }
      : null,
    line_items: (o.line_items || []).map((li) => ({
      title: li.title,
      quantity: li.quantity,
      price: li.price,
      sku: li.sku
    }))
  };
}

function createShopifyClient(config = {}) {
  const storeDomain = normalizeStoreDomain(
    config.storeDomain ?? process.env.SHOPIFY_STORE_DOMAIN
  );
  const accessToken = config.accessToken ?? process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
  const apiVersion = config.apiVersion ?? process.env.SHOPIFY_API_VERSION ?? DEFAULT_API_VERSION;
  const timeoutMs = Number(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  assertRequired(storeDomain, "SHOPIFY_STORE_DOMAIN");
  assertRequired(accessToken, "SHOPIFY_ADMIN_ACCESS_TOKEN");
  assertRequired(apiVersion, "SHOPIFY_API_VERSION");
  validateStoreDomain(storeDomain);

  const baseUrl = `https://${storeDomain}/admin/api/${apiVersion}`;

  async function request(method, path, { searchParams = {}, body, returnRaw = false } = {}) {
    const url = new URL(`${baseUrl}/${path.replace(/^\//, "")}`);
    Object.entries(searchParams).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    });

    let attempt = 0;
    while (attempt <= MAX_RETRIES) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(url, {
          method,
          signal: controller.signal,
          headers: {
            "X-Shopify-Access-Token": accessToken,
            "Content-Type": "application/json"
          },
          body: body ? JSON.stringify(body) : undefined
        });

        clearTimeout(timeout);

        if (!response.ok) {
          const responseText = await response.text();
          const shouldRetry = response.status === 429 || response.status >= 500;
          if (shouldRetry && attempt < MAX_RETRIES) {
            attempt += 1;
            await delay(300 * attempt);
            continue;
          }
          throw new Error(
            `Shopify request failed (${response.status} ${response.statusText}) for ${method} ${path}: ${responseText}`
          );
        }

        if (returnRaw) {
          return response;
        }

        return response.json();
      } catch (error) {
        clearTimeout(timeout);
        const shouldRetry = attempt < MAX_RETRIES;
        const aborted = error && error.name === "AbortError";

        if (shouldRetry) {
          attempt += 1;
          await delay(300 * attempt);
          continue;
        }

        if (aborted) {
          throw new Error(`Shopify request timed out for ${method} ${path}.`);
        }

        throw error;
      }
    }
  }

  async function get(path, options = {}) {
    return request("GET", path, options);
  }

  async function getProductsPage(options = {}) {
    const safeLimit = normalizeLimit(options.limit, 50, 250);
    const hasCursor = Boolean(options.pageInfo);
    const searchParams = {
      limit: safeLimit,
      page_info: options.pageInfo || undefined
    };

    // Shopify cursor pagination only allows page_info + limit on subsequent pages.
    if (!hasCursor) {
      searchParams.status = options.status || "active";
    }

    const response = await get("products.json", {
      returnRaw: true,
      searchParams
    });
    const data = await response.json();
    const pagination = getPaginationFromLinkHeader(response.headers.get("link"));

    return {
      products: (data.products || []).map(mapProduct),
      nextPageInfo: pagination.nextPageInfo,
      previousPageInfo: pagination.previousPageInfo
    };
  }

  async function getOrdersPage(options = {}) {
    const safeLimit = normalizeLimit(options.limit, 50, 250);
    const hasCursor = Boolean(options.pageInfo);
    const searchParams = {
      limit: safeLimit,
      page_info: options.pageInfo || undefined
    };

    // Shopify cursor pagination only allows page_info + limit on subsequent pages.
    if (!hasCursor) {
      searchParams.status = options.status || "any";
      searchParams.fields =
        options.fields ||
        "id,name,created_at,financial_status,fulfillment_status,current_total_price,currency,line_items,customer";
    }

    const response = await get("orders.json", {
      returnRaw: true,
      searchParams
    });
    const data = await response.json();
    const pagination = getPaginationFromLinkHeader(response.headers.get("link"));

    return {
      orders: (data.orders || []).map(mapOrder),
      nextPageInfo: pagination.nextPageInfo,
      previousPageInfo: pagination.previousPageInfo
    };
  }

  async function getProducts(limitOrOptions = 10) {
    const options =
      typeof limitOrOptions === "object" && limitOrOptions !== null
        ? limitOrOptions
        : { limit: limitOrOptions };
    const page = await getProductsPage(options);
    return page.products;
  }

  async function getOrders(limitOrOptions = 10) {
    const options =
      typeof limitOrOptions === "object" && limitOrOptions !== null
        ? limitOrOptions
        : { limit: limitOrOptions };
    const page = await getOrdersPage(options);
    return page.orders;
  }

  return {
    request,
    get,
    getProductsPage,
    getOrdersPage,
    getProducts,
    getOrders
  };
}

async function getProducts(limitOrOptions = 10) {
  return createShopifyClient().getProducts(limitOrOptions);
}

async function getOrders(limitOrOptions = 10) {
  return createShopifyClient().getOrders(limitOrOptions);
}

async function getProductsPage(options = {}) {
  return createShopifyClient().getProductsPage(options);
}

async function getOrdersPage(options = {}) {
  return createShopifyClient().getOrdersPage(options);
}

module.exports = {
  createShopifyClient,
  getProductsPage,
  getOrdersPage,
  getProducts,
  getOrders
};
