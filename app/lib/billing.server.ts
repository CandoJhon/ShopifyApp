// app/lib/billing.server.ts

/**
 * Generic rate limit handling for Shopify GraphQL Admin API calls.
 *
 * Why this exists:
 * Although the @shopify/shopify-app-react-router SDK's billing methods (require,
 * request, check, createUsageRecord) handle billing-specific calls automatically,
 * any direct GraphQL calls we make against the Admin API (e.g., to verify
 * high-value orders against the Orders API) need their own retry logic.
 *
 * This module provides withRateLimit() — a generic wrapper that applies
 * exponential backoff with jitter to any async operation. It's not coupled to
 * billing; it can be used for any GraphQL call that may hit Shopify's rate limits.
 *
 * Strategy implemented (responds to requirement 4.2 of the technical brief):
 * - Exponential backoff: 1s, 2s, 4s + jitter (avoids thundering herd on 429s)
 * - Distinguishes retryable (429, 5xx, THROTTLED) from permanent errors (4xx)
 * - Max 4 attempts before giving up
 * - Preserves last error message in the final exception for debugging
 */

// ============================================================================
// Custom error type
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
// Retry configuration
// ============================================================================

const MAX_RETRIES = 4;
const BASE_DELAY_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calculates exponential backoff with jitter.
 * Jitter prevents thundering herd: when many instances retry simultaneously
 * after a 429, jitter desynchronizes them.
 */
function calculateBackoff(attempt: number): number {
  const exponential = Math.pow(2, attempt) * BASE_DELAY_MS;
  const jitter = Math.random() * BASE_DELAY_MS * 0.1;
  return exponential + jitter;
}

/**
 * Determines if an error should trigger a retry.
 * Retryable: 429 (rate limit), 5xx (server errors), THROTTLED (GraphQL extension)
 * Non-retryable: 4xx (client errors), authentication failures, validation errors
 */
function isRetryableError(error: unknown): boolean {
  if (error instanceof ShopifyApiError) {
    return error.retryable;
  }

  if (error instanceof Response) {
    return error.status === 429 || error.status >= 500;
  }

  return false;
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Wraps an async operation with retry logic for rate-limited Shopify API calls.
 *
 * @example
 *   const result = await withRateLimit(
 *     () => admin.graphql(QUERY, { variables }),
 *     "fetchOrderDetails",
 *   );
 *
 * @param operation - Async function to retry
 * @param operationName - Human-readable name for logging
 * @returns The result of the operation if it succeeds within MAX_RETRIES attempts
 * @throws ShopifyApiError after MAX_RETRIES failed retryable attempts, or
 *         immediately for non-retryable errors
 */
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
        `[Shopify API] ${operationName} failed (attempt ${attempt + 1}/${MAX_RETRIES}). ` +
          `Retrying in ${Math.round(delay)}ms...`,
      );
      await sleep(delay);
    }
  }

  // Include the last error's message for debugging visibility
  const lastErrorMessage =
    lastError instanceof Error ? lastError.message : String(lastError);

  throw new ShopifyApiError(
    `${operationName} failed after ${MAX_RETRIES} attempts. Last error: ${lastErrorMessage}`,
    "MAX_RETRIES_EXCEEDED",
    false,
  );
}