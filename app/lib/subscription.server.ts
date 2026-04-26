// app/lib/subscription.server.ts

/**
 * Subscription lifecycle management — lazy initialization model.
 *
 * Instead of requiring a subscription on every app load, we create the
 * subscription on-demand the first time a conversion arrives.
 *
 * Benefits:
 * 1. Merchant explores the app freely without being blocked by billing
 * 2. Subscription only created when there's actual revenue to charge
 * 3. Works with apps in Draft/Unpublished status
 */

import prisma from "../db.server";
import {
  createSubscription,
  getActiveSubscription,
  ShopifyApiError,
} from "./billing.server";

const CAPPED_AMOUNT_CENTS = 100_00;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminApiContext = any;

export interface ActiveSubscriptionInfo {
  shopifyChargeId: string;
  shopifyLineItemId: string;
}

export type EnsureSubscriptionResult =
  | { active: ActiveSubscriptionInfo }
  | { pending: { confirmationUrl: string } };

/**
 * Ensures the shop has an active subscription, creating one if needed.
 * Returns subscription details for createUsageRecord, or a confirmation URL
 * if the merchant needs to approve a newly-created pending subscription.
 */
export async function ensureActiveSubscription(
  admin: AdminApiContext,
  shop: string,
  appUrl: string,
  isTest: boolean,
): Promise<EnsureSubscriptionResult> {
  // Step 1: Check our DB cache first
  const dbRecord = await prisma.appSubscription.findUnique({ where: { shop } });

  if (dbRecord && dbRecord.status === "ACTIVE" && dbRecord.shopifyLineItemId) {
    return {
      active: {
        shopifyChargeId: dbRecord.shopifyChargeId,
        shopifyLineItemId: dbRecord.shopifyLineItemId,
      },
    };
  }

  // Step 2: DB record missing or not active — sync with Shopify
  const shopifyActive = await getActiveSubscription(admin);

  if (shopifyActive) {
    await prisma.appSubscription.upsert({
      where: { shop },
      create: {
        shop,
        shopifyChargeId: shopifyActive.id,
        shopifyLineItemId: shopifyActive.lineItemId,
        status: "ACTIVE",
        cappedAmountCents: CAPPED_AMOUNT_CENTS,
        test: isTest,
        activatedAt: new Date(),
      },
      update: {
        shopifyChargeId: shopifyActive.id,
        shopifyLineItemId: shopifyActive.lineItemId,
        status: "ACTIVE",
        activatedAt: new Date(),
      },
    });

    return {
      active: {
        shopifyChargeId: shopifyActive.id,
        shopifyLineItemId: shopifyActive.lineItemId,
      },
    };
  }

  // Step 3: No subscription exists — create new one
  const returnUrl = `${appUrl}/app`;
  const created = await createSubscription(
    admin,
    CAPPED_AMOUNT_CENTS,
    returnUrl,
    isTest,
  );

  await prisma.appSubscription.upsert({
    where: { shop },
    create: {
      shop,
      shopifyChargeId: created.id,
      shopifyLineItemId: created.lineItemId,
      status: created.status,
      cappedAmountCents: CAPPED_AMOUNT_CENTS,
      test: isTest,
    },
    update: {
      shopifyChargeId: created.id,
      shopifyLineItemId: created.lineItemId,
      status: created.status,
    },
  });

  if (!created.confirmationUrl) {
    throw new ShopifyApiError(
      "Subscription created but no confirmationUrl returned",
      "MISSING_CONFIRMATION_URL",
      false,
    );
  }

  return { pending: { confirmationUrl: created.confirmationUrl } };
}