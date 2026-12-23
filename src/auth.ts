import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { ABSENT, auditEmail, auditSubject, bearerPrincipal } from "./audit.js";

export type RejectionReason =
  | "missing_token"
  | "inactive"
  | "wrong_client"
  | "introspection_unreachable"
  | "introspection_error";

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

type IntrospectionResponse = Record<string, unknown>;

const OIDC_VARIABLES = {
  issuer: "ALTDMP_OIDC_ISSUER",
  clientId: "ALTDMP_OIDC_CLIENT_ID",
  clientSecret: "ALTDMP_OIDC_CLIENT_SECRET",
} as const;
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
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
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${OIDC_VARIABLES.issuer} must be a URL, got "${raw}".`);
  }
  const isLoopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname);
  if (url.protocol !== "https:" && !isLoopbackHttp) {
    throw new Error(`${OIDC_VARIABLES.issuer} must use https, got "${raw}".`);
  }
  return raw.replace(/\/+$/, "");
}

export function serviceCaller(headers: IncomingHttpHeaders): CallerIdentity {
  const onBehalfOf = headers["x-on-behalf-of"];
  return {
    kind: "service",
    principal: bearerPrincipal(headers.authorization),
    onBehalfOf: auditEmail(Array.isArray(onBehalfOf) ? onBehalfOf[0] : onBehalfOf),
  };
}

function rejected(status: 401 | 403, reason: RejectionReason): CallerIdentity {
  return { kind: "rejected", status, reason };
}

function bearerToken(authorization: string | undefined): string | undefined {
  return authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
}

function unverifiedIssuer(token: string): unknown {
  const payloadSegment = token.split(".")[1];
  if (!payloadSegment) return undefined;
  try {
    return JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8"))?.iss;
  } catch {
    return undefined;
  }
}

function isServiceCall(token: string, headers: IncomingHttpHeaders): boolean {
  const issuer = unverifiedIssuer(token);
  const isGoogleToken = typeof issuer === "string" && GOOGLE_ISSUERS.has(issuer);
  return isGoogleToken && headers["x-serverless-authorization"] === undefined;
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

export function createOktaAuthenticator(config: OidcConfig): CallerAuthenticator {
  const cache = new IdentityCache();
  return async (headers) => {
    const token = bearerToken(headers.authorization);
    if (!token) return rejected(401, "missing_token");
    if (isServiceCall(token, headers)) return serviceCaller(headers);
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
