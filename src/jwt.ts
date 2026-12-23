export type JsonObject = Record<string, unknown>;

function decodeSegment(segment: string | undefined): JsonObject | undefined {
  if (!segment) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as JsonObject)
      : undefined;
  } catch {
    return undefined;
  }
}

export function unverifiedClaims(token: string): JsonObject | undefined {
  return decodeSegment(token.split(".")[1]);
}
