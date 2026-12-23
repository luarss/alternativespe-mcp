import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { ABSENT, auditEmail, auditSubject, bearerPrincipal } from "./audit.js";
import {
  createGoogleVerifier,
  type GoogleRejectionReason,
  type GoogleVerifierOptions,
  hasGoogleIssuer,
  type ServiceTokenConfig,
  type ServiceTokenVerifier,
} from "./google.js";
import { unverifiedClaims } from "./jwt.js";
import { secureUrl } from "./secure-url.js";

export type OktaRejectionReason =
  | "inactive"
  | "wrong_client"
  | "introspection_unreachable"
  | "introspection_error";

export type RejectionReason = "missing_token" | OktaRejectionReason | GoogleRejectionReason;

export type CallerIdentity =
  | { kind: "service"; principal: string; onBehalfOf: string }
  | { kind: "user"; principal: string; onBehalfOf: typeof ABSENT }
  | { kind: "rejected"; status: 401 | 403; reason: RejectionReason };

export type CallerAuthenticator = (headers: IncomingHttpHeaders) => Promise<CallerIdentity>;

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

export interface BearerAuthConfig {
  oidc: OidcConfig;
  serviceTokens?: ServiceTokenConfig;
}

type IntrospectionResponse = Record<string, unknown>;
type TokenCheck = (token: string) => Promise<CallerIdentity>;

const OIDC_VARIABLES = {
  issuer: "ALTDMP_OIDC_ISSUER",
  clientId: "ALTDMP_OIDC_CLIENT_ID",
  clientSecret: "ALTDMP_OIDC_CLIENT_SECRET",
} as const;
const INTROSPECTION_PATH = "/oauth2/v1/introspect";
const INTROSPECTION_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 1_000;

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

export function serviceCaller(headers: IncomingHttpHeaders): CallerIdentity {
  return {
    kind: "service",
    principal: bearerPrincipal(headers.authorization),
    onBehalfOf: onBehalfOf(headers),
  };
}

function rejected(status: 401 | 403, reason: RejectionReason): CallerIdentity {
  return { kind: "rejected", status, reason };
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
): Promise<IntrospectionResponse | RejectionReason> {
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

function identityFromIntrospection(
  introspection: IntrospectionResponse,
  config: OidcConfig,
): CallerIdentity {
  if (introspection.active !== true) return rejected(401, "inactive");
  if (introspection.client_id !== config.clientId) return rejected(403, "wrong_client");
  const login =
    introspection.username === undefined || introspection.username === ""
      ? introspection.sub
      : introspection.username;
  return { kind: "user", principal: auditSubject(login), onBehalfOf: ABSENT };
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

function createOktaCheck(config: OidcConfig): TokenCheck {
  const cache = new IdentityCache();
  return async (token) => {
    const cacheKey = tokenDigest(token);
    const cachedIdentity = cache.get(cacheKey);
    if (cachedIdentity) return cachedIdentity;
    const checkedAtMs = Date.now();
    const introspection = await introspect(config, token);
    if (typeof introspection === "string") return rejected(401, introspection);
    const identity = identityFromIntrospection(introspection, config);
    if (identity.kind === "user") cache.set(cacheKey, identity, cacheExpiry(introspection, checkedAtMs));
    return identity;
  };
}

async function checkServiceToken(
  token: string,
  headers: IncomingHttpHeaders,
  verifyServiceToken: ServiceTokenVerifier | undefined,
): Promise<CallerIdentity> {
  if (!verifyServiceToken) return rejected(401, "google_not_configured");
  const check = await verifyServiceToken(token);
  if (!check.verified) return rejected(401, check.reason);
  return { kind: "service", principal: auditEmail(check.email), onBehalfOf: onBehalfOf(headers) };
}

export function createBearerAuthenticator(
  config: BearerAuthConfig,
  googleOptions: GoogleVerifierOptions = {},
): CallerAuthenticator {
  const checkUserToken = createOktaCheck(config.oidc);
  const verifyServiceToken =
    config.serviceTokens && createGoogleVerifier(config.serviceTokens, googleOptions);
  return async (headers) => {
    const token = bearerToken(headers.authorization);
    if (!token) return rejected(401, "missing_token");
    if (hasGoogleIssuer(unverifiedClaims(token))) {
      return checkServiceToken(token, headers, verifyServiceToken);
    }
    return checkUserToken(token);
  };
}
