// app/lib/hmac.server.ts
import crypto from "node:crypto";

/**
 * HMAC verification for incoming Web Pixel requests.
 *
 * Why we need this:
 * The /api/conversion endpoint receives data from a public Web Pixel running in
 * the customer's browser. Without authentication, anyone could forge fake conversions
 * to (1) generate undeserved commissions for affiliates, (2) trigger fake billing
 * charges, or (3) flood our database with garbage.
 *
 * How HMAC protects us:
 * Both the pixel and the backend share a secret (HMAC_SECRET). The pixel signs each
 * payload with HMAC-SHA256 using the secret. The backend recalculates the signature
 * and compares — if they match, the request is authentic. An attacker who doesn't
 * know the secret cannot forge a valid signature for arbitrary payloads.
 */

const HMAC_ALGORITHM = "sha256";
const SIGNATURE_HEADER = "x-affiliate-signature";

/**
 * Computes HMAC-SHA256 signature for a payload.
 * Used both for verification (backend) and signing (could be used in tests).
 */
export function computeSignature(payload: string, secret: string): string {
  return crypto.createHmac(HMAC_ALGORITHM, secret).update(payload).digest("hex");
}

/**
 * Verifies that a received signature matches the expected HMAC of the payload.
 *
 * Uses crypto.timingSafeEqual to prevent timing attacks — a naive `===` comparison
 * can leak information about how many characters matched before differing, allowing
 * attackers to brute-force the signature one byte at a time.
 *
 * @param payload - Raw request body as string
 * @param receivedSignature - Signature from the X-Affiliate-Signature header
 * @param secret - Shared HMAC secret (from env)
 * @returns true if signature is valid, false otherwise
 */
export function verifySignature(
  payload: string,
  receivedSignature: string,
  secret: string,
): boolean {
  if (!payload || !receivedSignature || !secret) {
    return false;
  }

  const expectedSignature = computeSignature(payload, secret);

  // Both signatures must be the same length for timingSafeEqual
  if (expectedSignature.length !== receivedSignature.length) {
    return false;
  }

  try {
    return crypto.timingSafeEqual(
      Buffer.from(expectedSignature, "hex"),
      Buffer.from(receivedSignature, "hex"),
    );
  } catch {
    // timingSafeEqual throws if buffers have different lengths
    // (already checked above, but defensive programming)
    return false;
  }
}

/**
 * Extracts the signature header from a Request and verifies the payload.
 * Returns true only if the signature is present AND valid.
 */
export function verifyRequest(
  request: Request,
  payload: string,
  secret: string,
): boolean {
  const receivedSignature = request.headers.get(SIGNATURE_HEADER);

  if (!receivedSignature) {
    return false;
  }

  return verifySignature(payload, receivedSignature, secret);
}

export { SIGNATURE_HEADER };