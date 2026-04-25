// app/lib/money.ts

/**
 * Money utilities — all monetary values are stored as Int (cents) in the database.
 * This avoids floating point rounding errors that are unacceptable in billing systems.
 *
 * Conversion only happens at UI boundaries (input from user, output to display).
 */

/**
 * Converts a string amount from Shopify (e.g., "100.50") to cents (10050).
 * Handles edge cases like "100", "100.5", "100.50".
 */
export function parseAmountToCents(amount: string): number {
  const parsed = parseFloat(amount);

  if (isNaN(parsed) || parsed < 0) {
    throw new Error(`Invalid amount: "${amount}"`);
  }

  // Math.round avoids float artifacts: 100.555 → 10056 (banker's rounding alternative)
  return Math.round(parsed * 100);
}

/**
 * Calculates commission in cents.
 *
 * @param orderTotalCents - Order total in cents (e.g., 10000 for $100.00)
 * @param basisPoints - Commission rate in basis points (500 = 5%, 525 = 5.25%)
 * @returns Commission amount in cents, rounded to nearest cent
 *
 * @example
 *   calculateCommissionCents(10000, 500) // 500 ($5.00)
 *   calculateCommissionCents(10005, 500) // 500 ($5.00, rounded down from $5.0025)
 *   calculateCommissionCents(10000, 525) // 525 ($5.25)
 */
export function calculateCommissionCents(
  orderTotalCents: number,
  basisPoints: number,
): number {
  if (orderTotalCents < 0) {
    throw new Error(`Order total cannot be negative: ${orderTotalCents}`);
  }

  if (basisPoints < 0 || basisPoints > 10000) {
    throw new Error(
      `Basis points must be between 0 and 10000 (0% - 100%): ${basisPoints}`,
    );
  }

  // (cents * basisPoints) / 10000 — operates entirely on integers until final rounding
  return Math.round((orderTotalCents * basisPoints) / 10000);
}

/**
 * Formats cents as a human-readable currency string.
 *
 * @example
 *   formatCents(10000) // "$100.00"
 *   formatCents(525, "EUR") // "€5.25"
 */
export function formatCents(
  cents: number,
  currency: string = "USD",
): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).format(cents / 100);
}

/**
 * Converts basis points to a human-readable percentage string.
 *
 * @example
 *   formatBasisPoints(500) // "5%"
 *   formatBasisPoints(525) // "5.25%"
 */
export function formatBasisPoints(bp: number): string {
  const percentage = bp / 100;
  // toFixed(2) but trim trailing zeros: "5.00" → "5", "5.25" → "5.25"
  return `${parseFloat(percentage.toFixed(2))}%`;
}

/**
 * Parses a percentage from user input (e.g., "5.25") to basis points (525).
 *
 * @example
 *   parsePercentageToBasisPoints("5") // 500
 *   parsePercentageToBasisPoints("5.25") // 525
 */
export function parsePercentageToBasisPoints(percentage: string): number {
  const parsed = parseFloat(percentage);

  if (isNaN(parsed) || parsed < 0 || parsed > 100) {
    throw new Error(`Invalid percentage: "${percentage}"`);
  }

  return Math.round(parsed * 100);
}