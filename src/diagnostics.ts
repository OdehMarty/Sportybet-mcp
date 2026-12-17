const SENSITIVE_KEY_RE =
  /(authorization|cookie|token|secret|password|api.?key|otp|pin|share.?code|booking.?code)/i;
const SENSITIVE_VALUE_RE =
  /\b(authorization|set-cookie|cookie|token|secret|password|api.?key|otp|pin)\b\s*(?::|=|\s)\s*(?:bearer\s+)?[^,\s;]+/gi;
const BEARER_VALUE_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

export function sanitizeDiagnosticText(
  value: string | undefined,
): string | undefined {
  return value
    ?.replace(SENSITIVE_VALUE_RE, "$1=[REDACTED]")
    .replace(BEARER_VALUE_RE, "Bearer [REDACTED]");
}

export function safeResponseBody(text: string): string {
  let safeText = text;
  try {
    const parsed: unknown = JSON.parse(text);
    const redact = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(redact);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
          key,
          SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : redact(child),
        ]),
      );
    };
    safeText = JSON.stringify(redact(parsed));
  } catch {
    safeText = text
      .replace(SENSITIVE_VALUE_RE, "$1=[REDACTED]")
      .replace(BEARER_VALUE_RE, "Bearer [REDACTED]");
  }
  return safeText.slice(0, 500);
}
