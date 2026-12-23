import { type KeyObject, verify } from "node:crypto";
import { SigningKeyCache } from "./jwks.js";
import { decodeJwt, type DecodedJwt, type JsonObject } from "./jwt.js";

export type GoogleRejectionReason =
  | "google_not_configured"
  | "google_malformed"
  | "google_algorithm"
  | "google_unknown_key"
  | "google_keys_unreachable"
  | "google_signature"
  | "google_issuer"
  | "google_expired"
  | "google_not_yet_valid"
  | "google_audience"
  | "google_email_unverified"
  | "google_caller";

export interface ServiceTokenConfig {
  audience: string;
  callers: ReadonlySet<string>;
}

export interface GoogleVerifierOptions {
  certsUrl?: string;
  now?: () => number;
}

export type ServiceTokenCheck =
  | { verified: true; email: string }
  | { verified: false; reason: GoogleRejectionReason };

export type ServiceTokenVerifier = (token: string) => Promise<ServiceTokenCheck>;

const SERVICE_VARIABLES = {
  audience: "ALTDMP_SERVICE_AUDIENCE",
  callers: "ALTDMP_SERVICE_CALLERS",
} as const;
const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const CLOCK_SKEW_SECONDS = 60;

export function hasGoogleIssuer(claims: JsonObject | undefined): boolean {
  return typeof claims?.iss === "string" && GOOGLE_ISSUERS.has(claims.iss);
}

function callerList(raw: string): Set<string> {
  const callers = raw
    .split(",")
    .map((caller) => caller.trim().toLowerCase())
    .filter((caller) => caller !== "");
  if (callers.length === 0) {
    throw new Error(`${SERVICE_VARIABLES.callers} must list at least one service account email.`);
  }
  return new Set(callers);
}

export function serviceTokenConfigFromEnv(env: NodeJS.ProcessEnv): ServiceTokenConfig | undefined {
  const audience = env[SERVICE_VARIABLES.audience];
  const callers = env[SERVICE_VARIABLES.callers];
  if (!audience && !callers) return undefined;
  if (!audience || !callers) {
    const missingName = audience ? SERVICE_VARIABLES.callers : SERVICE_VARIABLES.audience;
    throw new Error(
      `Service tokens are only partly configured: ${missingName} must also be set, or both ALTDMP_SERVICE_* unset.`,
    );
  }
  return { audience, callers: callerList(callers) };
}

function refused(reason: GoogleRejectionReason): ServiceTokenCheck {
  return { verified: false, reason };
}

function isAfter(claim: unknown, nowSeconds: number): boolean {
  return typeof claim === "number" && claim > nowSeconds + CLOCK_SKEW_SECONDS;
}

function timingProblem(claims: JsonObject, nowSeconds: number): GoogleRejectionReason | undefined {
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= nowSeconds) {
    return "google_expired";
  }
  if (isAfter(claims.iat, nowSeconds) || isAfter(claims.nbf, nowSeconds)) return "google_not_yet_valid";
  return undefined;
}

function checkClaims(
  claims: JsonObject,
  config: ServiceTokenConfig,
  nowSeconds: number,
): ServiceTokenCheck {
  if (!hasGoogleIssuer(claims)) return refused("google_issuer");
  const timing = timingProblem(claims, nowSeconds);
  if (timing) return refused(timing);
  if (claims.aud !== config.audience) return refused("google_audience");
  if (claims.email_verified !== true) return refused("google_email_unverified");
  const email = claims.email;
  if (typeof email !== "string" || !config.callers.has(email.toLowerCase())) {
    return refused("google_caller");
  }
  return { verified: true, email };
}

async function signatureProblem(
  jwt: DecodedJwt,
  signingKeys: SigningKeyCache,
): Promise<GoogleRejectionReason | undefined> {
  if (jwt.header.alg !== "RS256") return "google_algorithm";
  if (typeof jwt.header.kid !== "string") return "google_unknown_key";
  const key = await signingKeys.keyFor(jwt.header.kid);
  if (key === "unreachable") return "google_keys_unreachable";
  if (key === "unknown") return "google_unknown_key";
  return hasValidSignature(jwt, key) ? undefined : "google_signature";
}

function hasValidSignature(jwt: DecodedJwt, key: KeyObject): boolean {
  try {
    return verify("RSA-SHA256", Buffer.from(jwt.signingInput), key, jwt.signature);
  } catch {
    return false;
  }
}

export function createGoogleVerifier(
  config: ServiceTokenConfig,
  options: GoogleVerifierOptions = {},
): ServiceTokenVerifier {
  const now = options.now ?? Date.now;
  const signingKeys = new SigningKeyCache(options.certsUrl ?? GOOGLE_CERTS_URL, now);
  return async (token) => {
    const jwt = decodeJwt(token);
    if (!jwt) return refused("google_malformed");
    const problem = await signatureProblem(jwt, signingKeys);
    if (problem) return refused(problem);
    return checkClaims(jwt.claims, config, Math.floor(now() / 1000));
  };
}
