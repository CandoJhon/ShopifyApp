// app/lib/billing.server.ts

/**
 * Shopify Billing API helpers.
 *
 * Implements the three core operations:
 * 1. createSubscription — create a "Capped Amount" plan when merchant installs
 * 2. getActiveSubscription — verify subscription is ACTIVE before charging
 * 3. createUsageRecord — charge the 5% commission per referred sale
 *
 * All GraphQL calls are wrapped with withRateLimit() which implements:
 * - Exponential backoff with jitter (1s, 2s, 4s + random)
 * - Distinguishes retryable (429, 5xx, THROTTLED) from permanent errors (4xx)
 * - Max 4 attempts before giving up
 *
 * Idempotency:
 * - createUsageRecord uses idempotencyKey = orderId
 * - This means Shopify will not create duplicate charges even if our retry logic
 *   re-sends the same request after a transient failure
 */

import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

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
    extensions?: {
      code?: string;
      cost?: {
        requestedQueryCost: number;
        actualQueryCost: number;
      };
    };
  }>;
}

// ============================================================================
// Custom errors
// ============================================================================

export class BillingError extends Error {
  constructor(
    message: string,
    public code: string,
    public retryable: boolean = false,
  ) {
    super(message);
    this.name = "BillingError";
  }
}

// ============================================================================
// Retry wrapper with exponential backoff + jitter
// ============================================================================

const MAX_RETRIES = 4;
const BASE_DELAY_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function calculateBackoff(attempt: number): number {
  // 2^attempt * BASE_DELAY + random jitter (0-10% of base delay)
  const exponential = Math.pow(2, attempt) * BASE_DELAY_MS;
  const jitter = Math.random() * BASE_DELAY_MS * 0.1;
  return exponential + jitter;
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof BillingError) {
    return error.retryable;
  }

  if (error instanceof Response) {
    // 429 = rate limit, 5xx = server errors
    return error.status === 429 || error.status >= 500;
  }

  return false;
}

/**
 * Wraps a GraphQL call with retry logic.
 * Retries on 429, 5xx, and THROTTLED errors with exponential backoff + jitter.
 */
async function withRateLimit<T>(
  operation: () => Promise<T>,
  operationName: string = "GraphQL call",
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (!isRetryableError(error)) {
        // Permanent error: don't retry
        throw error;
      }

      if (attempt === MAX_RETRIES - 1) {
        // Last attempt: give up
        break;
      }

      const delay = calculateBackoff(attempt);
      console.warn(
        `[Billing] ${operationName} failed (attempt ${attempt + 1}/${MAX_RETRIES}). ` +
          `Retrying in ${Math.round(delay)}ms...`,
      );
      await sleep(delay);
    }
  }

  // Include the last error's message for debugging
  const lastErrorMessage =
    lastError instanceof Error ? lastError.message : String(lastError);

  throw new BillingError(
    `${operationName} failed after ${MAX_RETRIES} attempts. Last error: ${lastErrorMessage}`,
    "MAX_RETRIES_EXCEEDED",
    false,
  );
}

// ============================================================================
// Helper: execute GraphQL and detect throttling
// ============================================================================

async function executeGraphQL<T>(
  admin: AdminApiContext,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const response = await admin.graphql(query, { variables });

  if (!response.ok) {
    if (response.status === 429) {
      throw new BillingError("Rate limited by Shopify", "RATE_LIMIT", true);
    }
    if (response.status >= 500) {
      throw new BillingError(
        `Shopify server error: ${response.status}`,
        "SERVER_ERROR",
        true,
      );
    }
    throw new BillingError(
      `Shopify API error: ${response.status}`,
      "API_ERROR",
      false,
    );
  }

  const json = (await response.json()) as GraphQLResponse<T>;

  // Check for THROTTLED in GraphQL extensions (different from HTTP 429)
  if (json.errors) {
    const throttled = json.errors.find(
      (e) => e.extensions?.code === "THROTTLED",
    );
    if (throttled) {
      throw new BillingError("GraphQL throttled", "THROTTLED", true);
    }

    // Other GraphQL errors are usually permanent
    throw new BillingError(
      json.errors.map((e) => e.message).join("; "),
      "GRAPHQL_ERROR",
      false,
    );
  }

  if (!json.data) {
    throw new BillingError("Empty response from Shopify", "EMPTY_RESPONSE", false);
  }

  return json.data;
}

// ============================================================================
// 1. Create subscription (called on app install)
// ============================================================================

const CREATE_SUBSCRIPTION_MUTATION = `
  mutation AppSubscriptionCreate(
    $name: String!
    $returnUrl: URL!
    $test: Boolean!
    $cappedAmount: Decimal!
    $currencyCode: CurrencyCode!
  ) {
    appSubscriptionCreate(
      name: $name
      returnUrl: $returnUrl
      test: $test
      lineItems: [
        {
          plan: {
            appUsagePricingDetails: {
              cappedAmount: { amount: $cappedAmount, currencyCode: $currencyCode }
              terms: "5% per referred sale"
            }
          }
        }
      ]
    ) {
      appSubscription {
        id
        status
        lineItems { id }
      }
      confirmationUrl
      userErrors {
        field
        message
      }
    }
  }
`;

interface CreateSubscriptionVars {
  name: string;
  returnUrl: string;
  test: boolean;
  cappedAmountCents: number;
  currencyCode?: string;
}

export async function createSubscription(
  admin: AdminApiContext,
  vars: CreateSubscriptionVars,
): Promise<SubscriptionResult> {
  const cappedAmountDollars = (vars.cappedAmountCents / 100).toFixed(2);

  const data = await withRateLimit(
    () =>
      executeGraphQL<{
        appSubscriptionCreate: {
          appSubscription: {
            id: string;
            status: string;
            lineItems: Array<{ id: string }>;
          } | null;
          confirmationUrl: string | null;
          userErrors: Array<{ field: string[]; message: string }>;
        };
      }>(admin, CREATE_SUBSCRIPTION_MUTATION, {
        name: vars.name,
        returnUrl: vars.returnUrl,
        test: vars.test,
        cappedAmount: cappedAmountDollars,
        currencyCode: vars.currencyCode ?? "USD",
      }),
    "createSubscription",
  );

  const result = data.appSubscriptionCreate;

  if (result.userErrors.length > 0) {
    throw new BillingError(
      result.userErrors.map((e) => e.message).join("; "),
      "USER_ERROR",
      false,
    );
  }

  if (!result.appSubscription || !result.confirmationUrl) {
    throw new BillingError(
      "Shopify did not return subscription details",
      "INVALID_RESPONSE",
      false,
    );
  }

  return {
    id: result.appSubscription.id,
    lineItemId: result.appSubscription.lineItems[0].id,
    status: result.appSubscription.status,
    confirmationUrl: result.confirmationUrl,
  };
}

// ============================================================================
// 2. Get active subscription (called before each charge to verify status)
// ============================================================================

const GET_ACTIVE_SUBSCRIPTION_QUERY = `
  query ActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        status
        lineItems { id }
      }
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
      }>(admin, GET_ACTIVE_SUBSCRIPTION_QUERY, {}),
    "getActiveSubscription",
  );

  const subscriptions = data.currentAppInstallation.activeSubscriptions;
  const active = subscriptions.find((s) => s.status === "ACTIVE");

  if (!active) {
    return null;
  }

  return {
    id: active.id,
    lineItemId: active.lineItems[0].id,
    status: active.status,
  };
}

// ============================================================================
// 3. Create usage record (the actual 5% charge)
// ============================================================================

const CREATE_USAGE_RECORD_MUTATION = `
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
      appUsageRecord {
        id
        createdAt
      }
      userErrors {
        field
        message
      }
    }
  }
`;

interface CreateUsageRecordVars {
  subscriptionLineItemId: string;
  amountCents: number;
  currencyCode?: string;
  description: string;
  idempotencyKey: string;
}

export async function createUsageRecord(
  admin: AdminApiContext,
  vars: CreateUsageRecordVars,
): Promise<UsageRecordResult> {
  const amountDollars = (vars.amountCents / 100).toFixed(2);

  const data = await withRateLimit(
    () =>
      executeGraphQL<{
        appUsageRecordCreate: {
          appUsageRecord: { id: string; createdAt: string } | null;
          userErrors: Array<{ field: string[]; message: string }>;
        };
      }>(admin, CREATE_USAGE_RECORD_MUTATION, {
        subscriptionLineItemId: vars.subscriptionLineItemId,
        price: {
          amount: amountDollars,
          currencyCode: vars.currencyCode ?? "USD",
        },
        description: vars.description,
        idempotencyKey: vars.idempotencyKey,
      }),
    "createUsageRecord",
  );

  const result = data.appUsageRecordCreate;

  if (result.userErrors.length > 0) {
    throw new BillingError(
      result.userErrors.map((e) => e.message).join("; "),
      "USER_ERROR",
      false,
    );
  }

  if (!result.appUsageRecord) {
    throw new BillingError(
      "Shopify did not return usage record",
      "INVALID_RESPONSE",
      false,
    );
  }

  return {
    id: result.appUsageRecord.id,
    createdAt: result.appUsageRecord.createdAt,
  };
}