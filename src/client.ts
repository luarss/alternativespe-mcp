import { RateBudget } from "./rate-budget.js";

/**
 * Thin HTTP client for the Alternatives Partner API v3 (https://api.altdmp.io/v3).
 *
 * Handles the API-key -> bearer-token exchange, caches the token until it is
 * close to expiry, and exposes helpers for the list/detail endpoints.
 */

export interface AltDmpClientOptions {
  apiKey?: string;
  /** Base URL without a trailing slash, e.g. https://api.altdmp.io/v3 */
  baseUrl?: string;
  maxRowsPerCall?: number;
  maxRequestsPerMinute?: number;
}

interface TokenResponse {
  access_token: string;
  token_duration: number; // minutes
  expires_at: string; // ISO 8601
}

export interface ListParams {
  limit?: number;
  offset?: number;
  search?: string;
  ordering?: string;
  /** Filter tree passed in the POST body (all / any / not). */
  filters?: Record<string, unknown>;
}

export type QueryParams = Record<string, string | number | undefined>;

export interface RequestScope {
  callerBudget?: RateBudget;
}

const DEFAULT_BASE_URL = "https://api.altdmp.io/v3";

const UNSAFE_PATH_SEGMENT = /[\/\\?#%\s]|\.\./;
const UNSAFE_PATH_SEGMENT_MESSAGE = "Refused a request path segment that is not a plain identifier.";

const API_DEFAULT_LIMIT = 20;

/** Refresh the token this many milliseconds before it actually expires. */
const TOKEN_REFRESH_SKEW_MS = 60_000;

export class AltDmpError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "AltDmpError";
  }
}

export interface VendorFailure {
  method: string;
  path: string;
  status: number;
  body: string;
}

export class VendorRequestError extends AltDmpError {
  constructor(public readonly failure: VendorFailure) {
    super(`The data API request failed with HTTP ${failure.status}.`, failure.status);
    this.name = "VendorRequestError";
  }
}

const MAX_LOGGED_BODY_LENGTH = 1_000;
const TRUNCATION_MARK = "...[truncated]";
const REDACTED = "[redacted]";
const UUID_SEGMENT = /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi;

function loggablePath(url: string): string {
  return new URL(url).pathname.replace(UUID_SEGMENT, "/:uuid");
}

function withoutSecrets(text: string, secrets: (string | null | undefined)[]): string {
  return secrets.reduce<string>(
    (cleaned, secret) => (secret ? cleaned.split(secret).join(REDACTED) : cleaned),
    text,
  );
}

function truncated(text: string): string {
  if (text.length <= MAX_LOGGED_BODY_LENGTH) return text;
  return `${text.slice(0, MAX_LOGGED_BODY_LENGTH)}${TRUNCATION_MARK}`;
}

export class AltDmpClient {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  readonly maxRowsPerCall: number | undefined;
  private readonly requestBudget: RateBudget | undefined;
  private token: string | null = null;
  private tokenExpiresAt = 0; // epoch ms
  private tokenRefresh: Promise<string> | null = null;

  constructor(options: AltDmpClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.maxRowsPerCall = options.maxRowsPerCall;
    this.requestBudget =
      options.maxRequestsPerMinute === undefined ? undefined : new RateBudget(options.maxRequestsPerMinute);
  }

  private cappedLimit(limit: number | undefined): number | undefined {
    if (this.maxRowsPerCall === undefined) return limit;
    return Math.min(limit ?? API_DEFAULT_LIMIT, this.maxRowsPerCall);
  }

  private spendRequest(callerBudget?: RateBudget): void {
    const callerRetry = callerBudget?.retryInSeconds();
    if (callerBudget && callerRetry !== undefined) {
      throw new AltDmpError(
        `This server allows ${callerBudget.maxPerMinute} API requests per minute for each user, ` +
          `and your budget is spent. Retry in ${callerRetry} seconds.`,
        429,
      );
    }
    const sharedRetry = this.requestBudget?.retryInSeconds();
    if (this.requestBudget && sharedRetry !== undefined) {
      throw new AltDmpError(
        `This server allows ${this.requestBudget.maxPerMinute} API requests per minute across all ` +
          `callers, and that budget is spent. Retry in ${sharedRetry} seconds.`,
        429,
      );
    }
    callerBudget?.spend();
    this.requestBudget?.spend();
  }

  /** Exchange the API key for a bearer token, reusing a cached one when valid. */
  private async getToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt - TOKEN_REFRESH_SKEW_MS) {
      return this.token;
    }
    // Collapse concurrent refreshes into a single request.
    if (!this.tokenRefresh) {
      this.tokenRefresh = this.issueToken().finally(() => {
        this.tokenRefresh = null;
      });
    }
    return this.tokenRefresh;
  }

  private async issueToken(): Promise<string> {
    if (!this.apiKey) {
      throw new AltDmpError(
        "ALTDMP_API_KEY environment variable is not set. " +
          "Obtain credentials from support@alternatives.pe.",
      );
    }
    this.spendRequest();
    const res = await fetch(`${this.baseUrl}/token/issue/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: this.apiKey }),
    });
    if (!res.ok) throw await this.vendorFailure("POST", `${this.baseUrl}/token/issue/`, res);
    const data = (await res.json()) as TokenResponse;
    this.token = data.access_token;
    this.tokenExpiresAt = data.expires_at
      ? Date.parse(data.expires_at)
      : Date.now() + (data.token_duration ?? 1440) * 60_000;
    return this.token;
  }

  /**
   * GET a resource under /partners/, e.g. `capital-receivers/{uuid}/`.
   */
  async get(path: string, query: QueryParams = {}, scope: RequestScope = {}): Promise<unknown> {
    const url = new URL(this.partnersUrl(path));
    const { limit, ...otherParams } = query;
    for (const [key, value] of Object.entries(otherParams)) {
      if (value != null && value !== "") url.searchParams.set(key, String(value));
    }
    if ("limit" in query) {
      const requested = limit == null || limit === "" ? undefined : Number(limit);
      const capped = this.cappedLimit(requested);
      if (capped !== undefined) url.searchParams.set("limit", String(capped));
    }
    return this.request("GET", url.toString(), undefined, scope);
  }

  /**
   * POST a filtered list request. `filters` goes in the body; pagination,
   * search and ordering stay in the query string.
   */
  async list(path: string, params: ListParams = {}, scope: RequestScope = {}): Promise<unknown> {
    const url = new URL(this.partnersUrl(path));
    const limit = this.cappedLimit(params.limit);
    if (limit !== undefined) url.searchParams.set("limit", String(limit));
    if (params.offset != null) url.searchParams.set("offset", String(params.offset));
    if (params.search) url.searchParams.set("search", params.search);
    if (params.ordering) url.searchParams.set("ordering", params.ordering);

    const body = params.filters ? { filters: params.filters } : undefined;
    return this.request("POST", url.toString(), body, scope);
  }

  private partnersUrl(path: string): string {
    const clean = path.replace(/^\/+/, "");
    refuseUnsafeSegments(clean.replace(/\/$/, "").split("/"));
    return `${this.baseUrl}/partners/${clean}`;
  }

  private async request(
    method: string,
    url: string,
    body: unknown,
    scope: RequestScope,
  ): Promise<unknown> {
    const token = await this.getToken();
    const send = () => {
      this.spendRequest(scope.callerBudget);
      return fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    };
    let res = await send();
    for (let attempt = 1; res.status === 429 && attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
      await res.body?.cancel();
      await sleep(retryDelayMs(res, attempt));
      res = await send();
    }
    if (!res.ok) throw await this.vendorFailure(method, url, res);
    return safeBody(res);
  }

  private async vendorFailure(method: string, url: string, res: Response): Promise<VendorRequestError> {
    const body = await res.text().catch(() => "");
    return new VendorRequestError({
      method,
      path: loggablePath(url),
      status: res.status,
      body: truncated(withoutSecrets(body, [this.apiKey, this.token])),
    });
  }
}

function refuseUnsafeSegments(segments: string[]): void {
  for (const segment of segments) {
    if (segment === "" || segment === "." || UNSAFE_PATH_SEGMENT.test(segment)) {
      throw new AltDmpError(UNSAFE_PATH_SEGMENT_MESSAGE);
    }
  }
}

export function partnersPath(...segments: string[]): string {
  refuseUnsafeSegments(segments);
  return `${segments.join("/")}/`;
}

const MAX_RATE_LIMIT_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 60_000;

function retryDelayMs(res: Response, attempt: number): number {
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1_000, MAX_RETRY_DELAY_MS);
    }
    const retryAt = Date.parse(retryAfter);
    if (!Number.isNaN(retryAt)) {
      return Math.min(Math.max(retryAt - Date.now(), 0), MAX_RETRY_DELAY_MS);
    }
  }
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function safeBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
