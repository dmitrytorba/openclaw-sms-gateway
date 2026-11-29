/**
 * Log redaction helpers. Info, warn and error lines land in the gateway
 * journal, which is kept for a long time, so they must not carry full phone
 * numbers or message text.
 */

/** Mask a phone number, keeping only its last 4 digits: "+15551234567" -> "***4567". */
export function maskPhone(phone: unknown): string {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.length <= 4) return "***";
  return `***${digits.slice(-4)}`;
}

/**
 * Mask every phone-number-like run (7 or more digits, optional leading +)
 * inside free text, such as a session key that embeds the sender.
 */
export function maskPhonesIn(text: unknown): string {
  return String(text ?? "").replace(/\+?\d{7,}/g, (m) => maskPhone(m));
}
