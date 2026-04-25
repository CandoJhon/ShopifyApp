// app/routes/api.conversion.tsx
import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";

import prisma from "../db.server";
import { verifyRequest } from "../lib/hmac.server";
import {
  parseAmountToCents,
  calculateCommissionCents,
} from "../lib/money";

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
      headers: { "Content-Type": "application/json" },
    },
  );
}

function successResponse(data: object): Response {
  return new Response(
    JSON.stringify({ success: true, ...data }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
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
// Background: process usage record (called after responding to pixel)
// ============================================================================

async function processUsageRecord(conversionId: string): Promise<void> {
  // Placeholder for Phase B step 6: Shopify usage record creation
  // We need to:
  // 1. Load the conversion + shop's session from DB
  // 2. Get an authenticated admin client for that shop
  // 3. Look up the active subscription's lineItemId
  // 4. Call createUsageRecord() from billing.server.ts
  // 5. Update conversion: status=CHARGED + shopifyChargeId, OR status=FAILED + failureReason
  //
  // This is intentionally left as a TODO because authenticating from a background
  // task requires careful handling of Shopify sessions — we'll implement it once
  // the install hook is in place (next step).

  console.info(
    `[api/conversion] processUsageRecord(${conversionId}) — TODO: implement in next step`,
  );
}