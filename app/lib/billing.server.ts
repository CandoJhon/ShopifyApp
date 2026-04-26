// app/lib/billing.server.ts

/**
 * Shopify Billing API helpers — direct GraphQL calls.
 *
 * We use direct GraphQL mutations instead of the SDK's billing.* methods because:
 * 1. The technical brief explicitly requests "crear UsageRecord mediante GraphQL"
 * 2. Direct GraphQL works regardless of Managed/Manual Pricing setting in
 *    the Partner Dashboard, which is gated behind App Store submission ($19 fee)
 * 3. Gives us full control over rate limit handling, error responses, and
 *    idempotency keys
 *
 * Three operations:
 * 1. createSubscription — invoked when first conversion arrives for a shop
 * 2. getActiveSubscription — verifies subscription before charging
 * 3. createUsageRecord — the actual 5% commission charge per referred sale
 *
 * All calls are wrapped with withRateLimit() (defined below).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminApiContext = any;

// ============================================================================
// Types
// ============================================================================

export interface SubscriptionResult {
  id: string;
  lineItemId: string;
  status: string;
  confirmationUrl?: string;
}

export interface UsageRecordResult {
  id: string;
  createdAt: string;
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{
    message: string;
    extensions?: { code?: string };
  }>;
}

// ============================================================================
// Custom error
// ============================================================================

export class ShopifyApiError extends Error {
  constructor(
    message: string,
    public code: string,
    public retryable: boolean = false,
  ) {
    super(message);
    this.name = "ShopifyApiError";
  }
}

// ============================================================================
// Rate limit retry wrapper (responds to brief requirement 4.2)
// ============================================================================

const MAX_RETRIES = 4;
const BASE_DELAY_MS = 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function calculateBackoff(attempt: number): number {
  return Math.pow(2, attempt) * BASE_DELAY_MS + Math.random() * BASE_DELAY_MS * 0.1;
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof ShopifyApiError) return error.retryable;
  if (error instanceof Response) return error.status === 429 || error.status >= 500;
  return false;
}

export async function withRateLimit<T>(
  operation: () => Promise<T>,
  operationName: string = "Shopify API call",
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isRetryableError(error)) throw error;
      if (attempt === MAX_RETRIES - 1) break;

      const delay = calculateBackoff(attempt);
      console.warn(
        `[Shopify API] ${operationName} retry ${attempt + 1}/${MAX_RETRIES} in ${Math.round(delay)}ms`,
      );
      await sleep(delay);
    }
  }

  const lastMsg = lastError instanceof Error ? lastError.message : String(lastError);
  throw new ShopifyApiError(
    `${operationName} failed after ${MAX_RETRIES} attempts. Last error: ${lastMsg}`,
    "MAX_RETRIES_EXCEEDED",
    false,
  );
}

// ============================================================================
// GraphQL execution helper
// ============================================================================

async function executeGraphQL<T>(
  admin: AdminApiContext,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const response = await admin.graphql(query, { variables });

  if (!response.ok) {
    if (response.status === 429) {
      throw new ShopifyApiError("Rate limited by Shopify", "RATE_LIMIT", true);
    }
    if (response.status >= 500) {
      throw new ShopifyApiError(`Server error: ${response.status}`, "SERVER_ERROR", true);
    }
    throw new ShopifyApiError(`API error: ${response.status}`, "API_ERROR", false);
  }

  const json = (await response.json()) as GraphQLResponse<T>;

  if (json.errors) {
    const throttled = json.errors.find((e) => e.extensions?.code === "THROTTLED");
    if (throttled) {
      throw new ShopifyApiError("GraphQL throttled", "THROTTLED", true);
    }
    throw new ShopifyApiError(
      json.errors.map((e) => e.message).join("; "),
      "GRAPHQL_ERROR",
      false,
    );
  }

  if (!json.data) {
    throw new ShopifyApiError("Empty response", "EMPTY_RESPONSE", false);
  }

  return json.data;
}

// ============================================================================
// 1. Create subscription
// ============================================================================

const CREATE_SUBSCRIPTION = `
  mutation AppSubscriptionCreate(
    $name: String!
    $returnUrl: URL!
    $test: Boolean!
    $cappedAmount: Decimal!
  ) {
    appSubscriptionCreate(
      name: $name
      returnUrl: $returnUrl
      test: $test
      lineItems: [
        {
          plan: {
            appUsagePricingDetails: {
              cappedAmount: { amount: $cappedAmount, currencyCode: USD }
              terms: "5% commission per referred sale, capped at $100/month"
            }
          }
        }
      ]
    ) {
      appSubscription { id status lineItems { id } }
      confirmationUrl
      userErrors { field message }
    }
  }
`;

export async function createSubscription(
  admin: AdminApiContext,
  cappedAmountCents: number,
  returnUrl: string,
  isTest: boolean,
): Promise<SubscriptionResult> {
  const cappedAmount = (cappedAmountCents / 100).toFixed(2);

  const data = await withRateLimit(
    () =>
      executeGraphQL<{
        appSubscriptionCreate: {
          appSubscription: { id: string; status: string; lineItems: Array<{ id: string }> } | null;
          confirmationUrl: string | null;
          userErrors: Array<{ field: string[]; message: string }>;
        };
      }>(admin, CREATE_SUBSCRIPTION, {
        name: "Affiliate Engine - 5% per sale",
        returnUrl,
        test: isTest,
        cappedAmount,
      }),
    "createSubscription",
  );

  const result = data.appSubscriptionCreate;

  if (result.userErrors.length > 0) {
    throw new ShopifyApiError(
      result.userErrors.map((e) => e.message).join("; "),
      "USER_ERROR",
      false,
    );
  }

  if (!result.appSubscription || !result.confirmationUrl) {
    throw new ShopifyApiError("Invalid response from Shopify", "INVALID_RESPONSE", false);
  }

  return {
    id: result.appSubscription.id,
    lineItemId: result.appSubscription.lineItems[0].id,
    status: result.appSubscription.status,
    confirmationUrl: result.confirmationUrl,
  };
}

// ============================================================================
// 2. Get active subscription
// ============================================================================

const GET_ACTIVE_SUBSCRIPTION = `
  query ActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions { id status lineItems { id } }
    }
  }
`;

export async function getActiveSubscription(
  admin: AdminApiContext,
): Promise<SubscriptionResult | null> {
  const data = await withRateLimit(
    () =>
      executeGraphQL<{
        currentAppInstallation: {
          activeSubscriptions: Array<{
            id: string;
            status: string;
            lineItems: Array<{ id: string }>;
          }>;
        };
      }>(admin, GET_ACTIVE_SUBSCRIPTION, {}),
    "getActiveSubscription",
  );

  const subs = data.currentAppInstallation.activeSubscriptions;
  const active = subs.find((s) => s.status === "ACTIVE");

  if (!active) return null;

  return {
    id: active.id,
    lineItemId: active.lineItems[0].id,
    status: active.status,
  };
}

// ============================================================================
// 3. Create usage record (5% commission charge)
// ============================================================================

const CREATE_USAGE_RECORD = `
  mutation AppUsageRecordCreate(
    $subscriptionLineItemId: ID!
    $price: MoneyInput!
    $description: String!
    $idempotencyKey: String!
  ) {
    appUsageRecordCreate(
      subscriptionLineItemId: $subscriptionLineItemId
      price: $price
      description: $description
      idempotencyKey: $idempotencyKey
    ) {
      appUsageRecord { id createdAt }
      userErrors { field message }
    }
  }
`;

export async function createUsageRecord(
  admin: AdminApiContext,
  lineItemId: string,
  amountCents: number,
  description: string,
  idempotencyKey: string,
): Promise<UsageRecordResult> {
  const amount = (amountCents / 100).toFixed(2);

  const data = await withRateLimit(
    () =>
      executeGraphQL<{
        appUsageRecordCreate: {
          appUsageRecord: { id: string; createdAt: string } | null;
          userErrors: Array<{ field: string[]; message: string }>;
        };
      }>(admin, CREATE_USAGE_RECORD, {
        subscriptionLineItemId: lineItemId,
        price: { amount, currencyCode: "USD" },
        description,
        idempotencyKey,
      }),
    "createUsageRecord",
  );

  const result = data.appUsageRecordCreate;

  if (result.userErrors.length > 0) {
    throw new ShopifyApiError(
      result.userErrors.map((e) => e.message).join("; "),
      "USER_ERROR",
      false,
    );
  }

  if (!result.appUsageRecord) {
    throw new ShopifyApiError("Invalid response", "INVALID_RESPONSE", false);
  }

  return {
    id: result.appUsageRecord.id,
    createdAt: result.appUsageRecord.createdAt,
  };
}