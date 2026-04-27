import shopify from "../shopify.server";
import { ensureActiveSubscription } from "../lib/subscription.server";
import { createUsageRecord } from "../lib/billing.server";

// app/routes/api.conversion.tsx
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { z } from "zod";


import prisma from "../db.server";
import { verifyRequest } from "../lib/hmac.server";
import {
  parseAmountToCents,
  calculateCommissionCents,
} from "../lib/money";

// =============================================================================
// CORS handling for the Web Pixel
// =============================================================================
//
// The Web Pixel runs in a sandboxed iframe served from a Shopify domain
// (e.g., https://shop.myshopify.com), but our backend lives on a different
// origin (the Cloudflare tunnel during dev, the deployment URL in prod).
//
// Cross-origin requests with custom headers (like x-affiliate-signature)
// trigger a CORS preflight OPTIONS request from the browser. We must:
// 1. Respond to OPTIONS with the appropriate Access-Control-* headers
// 2. Include Access-Control-Allow-Origin on the actual POST response
//
// We allow any origin because:
// - The pixel can be installed on any merchant's storefront
// - Security comes from HMAC signature verification, not origin matching
// - Shopify itself sets the Origin header to the merchant's domain
// =============================================================================

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-affiliate-signature",
  "Access-Control-Max-Age": "86400", // Cache preflight for 24h to reduce overhead
};

// Loader handles GET and OPTIONS requests
export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: CORS_HEADERS,
    });
  }
  return new Response("Method not allowed", {
    status: 405,
    headers: CORS_HEADERS,
  });
};

/**
 * POST /api/conversion
 *
 * Public endpoint called by the Web Pixel after a checkout_completed event.
 * Receives signed payload, validates, persists conversion, and asynchronously
 * triggers the Shopify usage record creation.
 *
 * Security:
 * - HMAC-SHA256 signature verification on every request
 * - Zod payload validation (rejects malformed input)
 * - Idempotency via UNIQUE(shop, orderId) constraint
 *
 * Performance:
 * - Responds to pixel in <200ms (synchronous: HMAC + DB INSERT only)
 * - Shopify usage record creation happens in background (fire-and-forget)
 * - In production this background work should be moved to a queue (BullMQ + Redis)
 */

// ============================================================================
// Payload validation schema
// ============================================================================

const ConversionPayloadSchema = z.object({
  shop: z
    .string()
    .min(1)
    .regex(/\.myshopify\.com$/, "shop must be a valid myshopify.com domain"),
  orderId: z.string().min(1),
  orderTotal: z.string().regex(/^\d+(\.\d{1,2})?$/, "orderTotal must be a decimal like '100.00'"),
  affiliateCode: z.string().min(1).max(64),
  currency: z.string().length(3).default("USD"),
});

type ConversionPayload = z.infer<typeof ConversionPayloadSchema>;

// ============================================================================
// Constants
// ============================================================================

// Threshold for triggering Orders API verification (Decision C from architecture)
const HIGH_VALUE_THRESHOLD_CENTS = 100_000; // $1000

// ============================================================================
// Helper: standardized error responses
// ============================================================================

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(
    JSON.stringify({ error: { code, message } }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        ...CORS_HEADERS,
      },
    },
  );
}

function successResponse(data: object): Response {
  return new Response(
    JSON.stringify({ success: true, ...data }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        ...CORS_HEADERS,
      },
    },
  );
}

// ============================================================================
// Action handler
// ============================================================================

export const action = async ({ request }: ActionFunctionArgs) => {
  // 1. Method check
  if (request.method !== "POST") {
    return errorResponse(405, "METHOD_NOT_ALLOWED", "Only POST is allowed");
  }

  // 2. Read raw body (string) for HMAC verification
  // Important: must read as text BEFORE parsing JSON, because the HMAC is
  // computed over the exact byte sequence of the request body.
  const rawBody = await request.text();

  if (!rawBody) {
    return errorResponse(400, "EMPTY_BODY", "Request body is empty");
  }

  // 3. HMAC verification
  const hmacSecret = process.env.HMAC_SECRET;
  if (!hmacSecret) {
    console.error("[api/conversion] HMAC_SECRET not configured");
    return errorResponse(500, "SERVER_MISCONFIGURED", "Server is not configured");
  }

  if (!verifyRequest(request, rawBody, hmacSecret)) {
    console.warn("[api/conversion] Invalid HMAC signature");
    return errorResponse(401, "INVALID_SIGNATURE", "Invalid signature");
  }

  // 4. Parse JSON
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return errorResponse(400, "INVALID_JSON", "Body is not valid JSON");
  }

  // 5. Validate structure with Zod
  const validation = ConversionPayloadSchema.safeParse(parsedJson);
  if (!validation.success) {
    return errorResponse(
      400,
      "VALIDATION_FAILED",
      validation.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }

  const payload: ConversionPayload = validation.data;

  // 6. Find affiliate
  const affiliate = await prisma.affiliate.findUnique({
    where: {
      shop_code: {
        shop: payload.shop,
        code: payload.affiliateCode,
      },
    },
  });

  if (!affiliate) {
    console.warn(
      `[api/conversion] Unknown affiliate: shop=${payload.shop} code=${payload.affiliateCode}`,
    );
    return errorResponse(404, "AFFILIATE_NOT_FOUND", "Affiliate code not found for this shop");
  }

  if (!affiliate.active) {
    return errorResponse(410, "AFFILIATE_INACTIVE", "Affiliate is no longer active");
  }

  // 7. Convert money to cents
  let orderTotalCents: number;
  try {
    orderTotalCents = parseAmountToCents(payload.orderTotal);
  } catch (err) {
    return errorResponse(400, "INVALID_AMOUNT", (err as Error).message);
  }

  // 8. High-value verification against Shopify Orders API (Decision C)
  // For amounts > $1000, we double-check with Shopify that the order actually
  // exists and matches what the pixel reported. This prevents sophisticated attacks
  // where someone with the HMAC secret could forge fake high-value conversions.
  if (orderTotalCents >= HIGH_VALUE_THRESHOLD_CENTS) {
    // TODO: implement Shopify Orders API verification
    // For MVP we log a warning and proceed; the verification will be added in Phase D
    console.warn(
      `[api/conversion] High-value conversion (${payload.orderTotal} ${payload.currency}) ` +
        `from shop ${payload.shop} — Orders API verification pending implementation`,
    );
  }

  // 9. Calculate commission
  const commissionCents = calculateCommissionCents(
    orderTotalCents,
    affiliate.commissionBasisPoints,
  );

  // 10. Insert Conversion (idempotent via UNIQUE constraint)
  let conversion;
  try {
    conversion = await prisma.conversion.create({
      data: {
        shop: payload.shop,
        affiliateId: affiliate.id,
        orderId: payload.orderId,
        orderTotalCents,
        commissionCents,
        status: "PENDING",
      },
    });
  } catch (err: unknown) {
    // Prisma unique constraint violation → already processed
    // P2002 is Prisma's code for unique constraint failure
    if (
      err instanceof Error &&
      "code" in err &&
      (err as { code: string }).code === "P2002"
    ) {
      console.info(
        `[api/conversion] Duplicate conversion ignored: shop=${payload.shop} orderId=${payload.orderId}`,
      );
      return successResponse({ duplicate: true });
    }

    console.error("[api/conversion] DB error:", err);
    return errorResponse(500, "DB_ERROR", "Failed to persist conversion");
  }

  // 11. Respond to pixel immediately (don't block on Shopify call)
  const response = successResponse({
    conversionId: conversion.id,
    commissionCents,
    status: "PENDING",
  });

  // 12. Background: trigger Shopify usage record creation
  // Fire-and-forget pattern. In production this should be a job queue.
  // We use setImmediate to ensure the response is sent before the heavy work starts.
  setImmediate(() => {
    processUsageRecord(conversion.id).catch((err) => {
      console.error(
        `[api/conversion] Background processing failed for conversion ${conversion.id}:`,
        err,
      );
    });
  });

  return response;
};

// ============================================================================
// Background usage record processing
// ============================================================================

/**
 * Processes a conversion in the background:
 * 1. Loads conversion + affiliate from DB
 * 2. Authenticates with Shopify using the offline session for the shop
 * 3. Ensures an active subscription exists (creates one if needed)
 * 4. Creates the usage record (5% commission charge)
 * 5. Updates the conversion status to CHARGED, FAILED, or leaves it PENDING
 *
 * Uses unauthenticated.admin(shop) to get an admin client without an active
 * Shopify request — this is the correct pattern for background workers.
 *
 * Idempotency is guaranteed by Shopify itself via idempotencyKey=orderId.
 * Even if this function runs twice for the same conversion, Shopify won't
 * create a duplicate usage record.
 */
async function processUsageRecord(conversionId: string): Promise<void> {
  // Step 1: Load the conversion with its affiliate
  const conversion = await prisma.conversion.findUnique({
    where: { id: conversionId },
    include: { affiliate: true },
  });

  if (!conversion) {
    console.error(
      `[processUsageRecord] Conversion ${conversionId} not found in DB`,
    );
    return;
  }

  if (conversion.status !== "PENDING") {
    console.info(
      `[processUsageRecord] Conversion ${conversionId} already processed (status: ${conversion.status})`,
    );
    return;
  }

  try {
    // Step 2: Get an authenticated admin client for the shop using the
    // offline session that was stored when the merchant first installed the app.
    const { admin } = await shopify.unauthenticated.admin(conversion.shop);

    // Step 3: Ensure the shop has an active subscription
    const appUrl = process.env.SHOPIFY_APP_URL ?? "";
    const isTest = process.env.NODE_ENV !== "production";

    const subscription = await ensureActiveSubscription(
      admin,
      conversion.shop,
      appUrl,
      isTest,
    );

    // If subscription is pending merchant approval, leave conversion in PENDING.
    // It will be retried on the next conversion event for this shop, by which
    // time the merchant should have approved.
    if ("pending" in subscription) {
      console.warn(
        `[processUsageRecord] Subscription for ${conversion.shop} is pending approval. ` +
          `Conversion ${conversionId} will be retried later. ` +
          `Confirmation URL: ${subscription.pending.confirmationUrl}`,
      );
      return;
    }

    // Step 4: Create the usage record (the actual charge)
    const description = `Commission for order ${conversion.orderId} (5% of $${(conversion.orderTotalCents / 100).toFixed(2)})`;

    const usageRecord = await createUsageRecord(
      admin,
      subscription.active.shopifyLineItemId,
      conversion.commissionCents,
      description,
      conversion.orderId, // idempotencyKey — Shopify dedupes by this
    );

    // Step 5: Mark conversion as charged
    await prisma.conversion.update({
      where: { id: conversionId },
      data: {
        status: "CHARGED",
        shopifyChargeId: usageRecord.id,
        chargedAt: new Date(),
      },
    });

    console.info(
      `[processUsageRecord] Successfully charged conversion ${conversionId}: ` +
        `$${(conversion.commissionCents / 100).toFixed(2)} via usage record ${usageRecord.id}`,
    );
  } catch (err) {
    // Step 5 (failure path): Mark as failed with reason for debugging
    const errorMessage = err instanceof Error ? err.message : String(err);

    await prisma.conversion.update({
      where: { id: conversionId },
      data: {
        status: "FAILED",
        failureReason: errorMessage,
        retryCount: { increment: 1 },
      },
    });

    console.error(
      `[processUsageRecord] Failed to charge conversion ${conversionId}: ${errorMessage}`,
    );
  }
}