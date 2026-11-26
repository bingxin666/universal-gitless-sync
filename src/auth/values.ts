/** Small, defensive value readers shared by the OAuth wire and session parsers. */

const MAX_TOKEN_LENGTH = 4096;
const NUMERIC = /^-?\d+(?:\.\d+)?$/;

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * An opaque provider string (token or device code): non-empty, bounded and free of
 * whitespace or control characters. Never trims, because a padded token is suspect.
 */
export function tokenString(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TOKEN_LENGTH) return undefined;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value;
}

/** Accepts a JSON number or a form-encoded numeric string; non-finite values are rejected. */
export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "" || !NUMERIC.test(text)) return undefined;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}
