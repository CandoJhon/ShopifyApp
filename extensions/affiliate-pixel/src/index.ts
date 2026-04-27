import { register } from "@shopify/web-pixels-extension";

/**
 * Affiliate Pixel - Web Pixel Extension
 *
 * Subscribed to: checkout_completed
 *
 * Flow:
 * 1. On every page in storefront, Theme Extension captures '?ref=' and writes
 *    to cookie 'affiliate_ref' + localStorage
 * 2. User completes checkout, Shopify fires 'checkout_completed' event
 * 3. This pixel reads the affiliate code from cookies (sandbox-accessible)
 * 4. POSTs the conversion to /api/conversion with HMAC signature
 *
 * Security:
 * - HMAC SHA-256 signature ensures the backend can verify the payload
 * - The shared secret must match the HMAC_SECRET env var on the backend
 *
 * Resilience:
 * - Uses keepalive: true so the request survives page navigation post-checkout
 * - Errors are logged but do not break the user checkout experience
 */

interface PixelSettings {
  backendUrl: string;
  hmacSecret: string;
}

async function computeHmacSignature(
  payload: string,
  secret: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    encoder.encode(payload),
  );

  return Array.from(new Uint8Array(signatureBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

register(({ analytics, browser, init, settings }) => {
  const pixelSettings = settings as unknown as PixelSettings;

  analytics.subscribe("checkout_completed", async (event) => {
    try {
      const cookieValue = await browser.cookie.get("affiliate_ref");

      if (!cookieValue) {
        return;
      }

      const affiliateCode = decodeURIComponent(cookieValue).trim().toUpperCase();

      const checkout = event.data?.checkout;
      if (!checkout) {
        console.warn("[affiliate-pixel] No checkout data in event");
        return;
      }

      const orderId = checkout.order?.id;
      const orderTotal = checkout.totalPrice?.amount;

      if (!orderId || !orderTotal) {
        console.warn("[affiliate-pixel] Missing orderId or orderTotal");
        return;
      }

      const shop = init.context.document.location.host;

      const payload = {
        shop,
        orderId: String(orderId),
        orderTotal: String(orderTotal),
        affiliateCode,
      };
      const payloadJson = JSON.stringify(payload);

      const signature = await computeHmacSignature(
        payloadJson,
        pixelSettings.hmacSecret,
      );

      await fetch(`${pixelSettings.backendUrl}/api/conversion`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-affiliate-signature": signature,
        },
        body: payloadJson,
        keepalive: true,
      });

      console.log("[affiliate-pixel] Conversion reported", {
        orderId,
        affiliateCode,
      });
    } catch (err) {
      console.error("[affiliate-pixel] Failed to report conversion:", err);
    }
  });
});