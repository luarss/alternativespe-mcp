export const ABSENT = "-";
export const INVALID = "invalid";

const MAX_EMAIL_LENGTH = 254;
const PLAIN_EMAIL = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;
const SUBJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;

function isPlainEmail(value: string): boolean {
  return value.length <= MAX_EMAIL_LENGTH && PLAIN_EMAIL.test(value);
}

export function auditEmail(value: unknown): string {
  if (value === undefined || value === "") return ABSENT;
  return typeof value === "string" && isPlainEmail(value) ? value : INVALID;
}

export function auditSubject(value: unknown): string {
  if (value === undefined || value === "") return ABSENT;
  if (typeof value !== "string") return INVALID;
  return SUBJECT_ID.test(value) || isPlainEmail(value) ? value : INVALID;
}

export function bearerPrincipal(authorization: string | undefined): string {
  const payloadSegment = authorization?.match(/^Bearer [^.]+\.([^.]+)\./i)?.[1];
  if (!payloadSegment) return ABSENT;
  try {
    const claims = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8"));
    if (claims.email !== undefined) return auditEmail(claims.email);
    return auditSubject(claims.sub);
  } catch {
    return INVALID;
  }
}
