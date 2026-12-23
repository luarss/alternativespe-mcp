import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { ABSENT, auditSubject, auditEmail, bearerPrincipal } from "./audit.js";
import { IntrospectionGate } from "./introspection-gate.js";
import { unverifiedClaims } from "./jwt.js";
import { secureUrl } from "./secure-url.js";

export type OktaRejectionReason = "malformed_token" | "inactive" | "not_user_access_token" | "wrong_client";

export type ConnectorKeyRejectionReason = "missing_connector_key" | "wrong_connector_key";

export type TokenRejectionReason =
  | "missing_token"
  | "google_not_trusted"
  | OktaRejectionReason
  | ConnectorKeyRejectionReason;

export type UnavailableReason = "introspection_busy" | "introspection_unreachable" | "introspection_error";

export type RejectionReason = TokenRejectionReason | UnavailableReason;

export type CallerRejection =
  | { kind: "rejected"; status: 401 | 403; reason: TokenRejectionReason }
  | { kind: "rejected"; status: 503; reason: UnavailableReason; retryAfterSeconds: number };

export type AuthenticatedBy = "okta" | "google" | "none";

export type CallerIdentity =
  | { kind: "service"; principal: string; onBehalfOf: string; authenticatedBy: "google" | "none" }
  | { kind: "user"; principal: string; onBehalfOf: typeof ABSENT; authenticatedBy: "okta" }
  | CallerRejection;

export type CallerAuthenticator = (headers: IncomingHttpHeaders) => Promise<CallerIdentity>;

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

export interface BearerAuthConfig {
  oidc: OidcConfig;
  trustCloudRunIam: boolean;
}

type IntrospectionResponse = Record<string, unknown>;
type IntrospectionOutcome = { kind: "answered"; introspection: IntrospectionResponse } | CallerRejection;
type TokenCheck = (token: string) => Promise<CallerIdentity>;

const OIDC_VARIABLES = {
  issuer: "ALTDMP_OIDC_ISSUER",
  clientId: "ALTDMP_OIDC_CLIENT_ID",
  clientSecret: "ALTDMP_OIDC_CLIENT_SECRET",
} as const;
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const INTROSPECTION_PATH = "/oauth2/v1/introspect";
const INTROSPECTION_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 1_000;
const REFUSAL_CACHE_TTL_MS = 60_000;
const UNAVAILABLE_RETRY_SECONDS = 5;
const MAX_INTROSPECTIONS_PER_MINUTE = 60;
const MAX_CONCURRENT_INTROSPECTIONS = 8;
const WELL_FORMED_TOKEN = /^[A-Za-z0-9_.-]{1,4096}$/;
const CACHEABLE_REFUSALS = new Set<RejectionReason>(["inactive", "not_user_access_token", "wrong_client"]);

export function oidcConfigFromEnv(env: NodeJS.ProcessEnv): OidcConfig | undefined {
  const fields = Object.keys(OIDC_VARIABLES) as (keyof OidcConfig)[];
  const missing = fields.filter((field) => !env[OIDC_VARIABLES[field]]);
  if (missing.length === fields.length) return undefined;
  if (missing.length > 0) {
    const missingNames = missing.map((field) => OIDC_VARIABLES[field]).join(", ");
    throw new Error(
      `OIDC is only partly configured: ${missingNames} must also be set, or all ALTDMP_OIDC_* unset.`,
    );
  }
  return {
    issuer: checkedIssuer(env[OIDC_VARIABLES.issuer] as string),
    clientId: env[OIDC_VARIABLES.clientId] as string,
    clientSecret: env[OIDC_VARIABLES.clientSecret] as string,
  };
}

function checkedIssuer(raw: string): string {
  secureUrl(OIDC_VARIABLES.issuer, raw);
  return raw.replace(/\/+$/, "");
}

function onBehalfOf(headers: IncomingHttpHeaders): string {
  const header = headers["x-on-behalf-of"];
  return auditEmail(Array.isArray(header) ? header[0] : header);
}

export function serviceCaller(
  headers: IncomingHttpHeaders,
  authenticatedBy: "google" | "none",
): CallerIdentity {
  return {
    kind: "service",
    authenticatedBy,
    principal: bearerPrincipal(headers.authorization),
    onBehalfOf: onBehalfOf(headers),
  };
}

function rejected(status: 401 | 403, reason: TokenRejectionReason): CallerRejection {
  return { kind: "rejected", status, reason };
}

function unavailable(reason: UnavailableReason, retryAfterSeconds: number): CallerRejection {
  return { kind: "rejected", status: 503, reason, retryAfterSeconds };
}

function bearerToken(authorization: string | undefined): string | undefined {
  return authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function introspect(
  config: OidcConfig,
  token: string,
): Promise<IntrospectionResponse | UnavailableReason> {
  const credentials = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64");
  let response: Response;
  try {
    response = await fetch(`${config.issuer}${INTROSPECTION_PATH}`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({ token, token_type_hint: "access_token" }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(INTROSPECTION_TIMEOUT_MS),
    });
  } catch {
    return "introspection_unreachable";
  }
  if (response.status !== 200) return "introspection_error";
  try {
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null ? (body as IntrospectionResponse) : "introspection_error";
  } catch {
    return "introspection_error";
  }
}

function isUserAccessToken(introspection: IntrospectionResponse): boolean {
  return (
    introspection.token_type === "Bearer" &&
    typeof introspection.uid === "string" &&
    introspection.uid !== ""
  );
}

function identityFromIntrospection(
  introspection: IntrospectionResponse,
  config: OidcConfig,
): CallerIdentity {
  if (introspection.active !== true) return rejected(401, "inactive");
  if (!isUserAccessToken(introspection)) return rejected(401, "not_user_access_token");
  if (introspection.client_id !== config.clientId) return rejected(403, "wrong_client");
  const login =
    introspection.username === undefined || introspection.username === ""
      ? introspection.sub
      : introspection.username;
  return { kind: "user", principal: auditSubject(login), onBehalfOf: ABSENT, authenticatedBy: "okta" };
}

function cacheExpiry(introspection: IntrospectionResponse, checkedAtMs: number): number {
  const ttlEnd = checkedAtMs + CACHE_TTL_MS;
  const tokenExpiry = introspection.exp;
  return typeof tokenExpiry === "number" ? Math.min(ttlEnd, tokenExpiry * 1000) : ttlEnd;
}

class IdentityCache {
  private readonly entries = new Map<string, { identity: CallerIdentity; expiresAtMs: number }>();

  get(key: string): CallerIdentity | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.identity;
  }

  set(key: string, identity: CallerIdentity, expiresAtMs: number): void {
    if (expiresAtMs <= Date.now()) return;
    this.entries.delete(key);
    if (this.entries.size >= CACHE_MAX_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(key, { identity, expiresAtMs });
  }
}

function isCacheableRefusal(identity: CallerIdentity): boolean {
  return identity.kind === "rejected" && CACHEABLE_REFUSALS.has(identity.reason);
}

async function gatedIntrospection(
  gate: IntrospectionGate,
  config: OidcConfig,
  token: string,
): Promise<IntrospectionOutcome> {
  if (!gate.tryEnter()) return unavailable("introspection_busy", gate.retryInSeconds());
  try {
    const introspection = await introspect(config, token);
    return typeof introspection === "string"
      ? unavailable(introspection, UNAVAILABLE_RETRY_SECONDS)
      : { kind: "answered", introspection };
  } finally {
    gate.leave();
  }
}

function createOktaCheck(config: OidcConfig): TokenCheck {
  const acceptedTokens = new IdentityCache();
  const refusedTokens = new IdentityCache();
  const pendingChecks = new Map<string, Promise<CallerIdentity>>();
  const gate = new IntrospectionGate(MAX_INTROSPECTIONS_PER_MINUTE, MAX_CONCURRENT_INTROSPECTIONS);

  async function checkWithOkta(token: string, cacheKey: string): Promise<CallerIdentity> {
    const checkedAtMs = Date.now();
    const outcome = await gatedIntrospection(gate, config, token);
    if (outcome.kind === "rejected") return outcome;
    const { introspection } = outcome;
    const identity = identityFromIntrospection(introspection, config);
    if (identity.kind === "user") {
      acceptedTokens.set(cacheKey, identity, cacheExpiry(introspection, checkedAtMs));
    } else if (isCacheableRefusal(identity)) {
      refusedTokens.set(cacheKey, identity, checkedAtMs + REFUSAL_CACHE_TTL_MS);
    }
    return identity;
  }

  return (token) => {
    const cacheKey = tokenDigest(token);
    const cachedIdentity = acceptedTokens.get(cacheKey) ?? refusedTokens.get(cacheKey);
    if (cachedIdentity) return Promise.resolve(cachedIdentity);
    const pendingCheck = pendingChecks.get(cacheKey);
    if (pendingCheck) return pendingCheck;
    const check = checkWithOkta(token, cacheKey).finally(() => pendingChecks.delete(cacheKey));
    pendingChecks.set(cacheKey, check);
    return check;
  };
}

function hasGoogleIssuer(token: string): boolean {
  const issuer = unverifiedClaims(token)?.iss;
  return typeof issuer === "string" && GOOGLE_ISSUERS.has(issuer);
}

function checkedByCloudRunIam(headers: IncomingHttpHeaders): boolean {
  return headers["x-serverless-authorization"] === undefined;
}

function googleCaller(headers: IncomingHttpHeaders, trustCloudRunIam: boolean): CallerIdentity {
  if (!trustCloudRunIam || !checkedByCloudRunIam(headers)) return rejected(401, "google_not_trusted");
  return serviceCaller(headers, "google");
}

export function createBearerAuthenticator(config: BearerAuthConfig): CallerAuthenticator {
  const checkUserToken = createOktaCheck(config.oidc);
  return async (headers) => {
    const token = bearerToken(headers.authorization);
    if (!token) return rejected(401, "missing_token");
    if (!WELL_FORMED_TOKEN.test(token)) return rejected(401, "malformed_token");
    if (hasGoogleIssuer(token)) return googleCaller(headers, config.trustCloudRunIam);
    return checkUserToken(token);
  };
}
