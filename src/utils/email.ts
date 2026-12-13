/**
 * A plausible email address from untrusted input, trimmed — or undefined.
 * Used for the optional receipt email a guest gives at print checkout; Stripe
 * rejects malformed addresses, so bad input is dropped rather than sent.
 */
export function cleanReceiptEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim();
  if (email.length === 0 || email.length > 254) return undefined;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : undefined;
}
