// app/lib/subscription.server.ts

/**
 * Subscription lifecycle management.
 *
 * Uses the @shopify/shopify-app-react-router billing API which:
 * - Handles authentication, redirects, and session management automatically
 * - Provides idiomatic methods (billing.check, billing.require, billing.request)
 * - Maintains the subscription's confirmation flow with the merchant
 *
 * Our role here is to keep our local DB in sync with Shopify's billing state,
 * which is needed for:
 * - Storing the lineItemId required for createUsageRecord later
 * - Showing subscription status in the merchant dashboard
 * - Tracking billing history for support/audit purposes
 */


import prisma from "../db.server";

// We use a generic type that accepts any billing context shape.
// The SDK's BillingContext has complex generics that depend on the app config,
// and importing the exact type couples us to internal SDK details.
// Using 'unknown' with type assertions inside the function is safer.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BillingApi = any;

const CAPPED_AMOUNT_CENTS = 100_00;

export interface SubscriptionSyncResult {
  hasActivePayment: boolean;
  subscriptionId?: string;
  lineItemId?: string;
  status?: string;
}

/**
 * Checks the shop's billing status with Shopify and syncs the result to our DB.
 *
 * @param billing - Billing context from authenticate.admin(request)
 * @param shop - Shop domain (e.g., "spike-test-erm4m9do.myshopify.com")
 * @param planName - The configured plan name (USAGE_PLAN from shopify.server.ts)
 * @param isTest - Whether this is a test charge (true for dev stores)
 */
export async function syncSubscriptionState(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  billing: BillingApi,
  shop: string,
  planName: string,
  isTest: boolean,
): Promise<SubscriptionSyncResult> {
  // billing.check returns the shop's current subscription state for the given plans
  const { hasActivePayment, appSubscriptions } = await billing.check({
    plans: [planName],
    isTest,
  });

  if (!hasActivePayment || appSubscriptions.length === 0) {
    return { hasActivePayment: false };
  }

  // Take the first matching active subscription
  const subscription = appSubscriptions[0];

  // The SDK doesn't expose lineItemId directly via billing.check — we need to
  // query it via GraphQL. For now we persist what we have; lineItemId will be
  // populated when we first create a usage record (it's part of that response
  // from billing.createUsageRecord).
  await prisma.appSubscription.upsert({
    where: { shop },
    create: {
      shop,
      shopifyChargeId: subscription.id,
      shopifyLineItemId: "", // Will be set on first createUsageRecord call
      status: "ACTIVE",
      cappedAmountCents: CAPPED_AMOUNT_CENTS,
      test: isTest,
      activatedAt: new Date(),
    },
    update: {
      shopifyChargeId: subscription.id,
      status: "ACTIVE",
      activatedAt: new Date(),
    },
  });

  return {
    hasActivePayment: true,
    subscriptionId: subscription.id,
    status: "ACTIVE",
  };
}

/**
 * Persists a usage record event to our local AppSubscription tracking.
 * Called after billing.createUsageRecord() succeeds.
 */
export async function recordSuccessfulUsage(
  shop: string,
  lineItemId: string,
): Promise<void> {
  await prisma.appSubscription.update({
    where: { shop },
    data: {
      shopifyLineItemId: lineItemId,
    },
  });
}