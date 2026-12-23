export type JsonObject = Record<string, unknown>;

export interface DecodedJwt {
  header: JsonObject;
  claims: JsonObject;
  signingInput: string;
  signature: Buffer;
}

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

export function decodeJwt(token: string): DecodedJwt | undefined {
  const segments = token.split(".");
  if (segments.length !== 3) return undefined;
  const [headerSegment, claimsSegment, signatureSegment] = segments;
  const header = decodeSegment(headerSegment);
  const claims = decodeSegment(claimsSegment);
  if (!header || !claims || !signatureSegment) return undefined;
  return {
    header,
    claims,
    signingInput: `${headerSegment}.${claimsSegment}`,
    signature: Buffer.from(signatureSegment, "base64url"),
  };
}
