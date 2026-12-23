import { createPublicKey, type JsonWebKey, type KeyObject } from "node:crypto";

export type KeyLookup = KeyObject | "unknown" | "unreachable";

interface KeySet {
  keys: Map<string, KeyObject>;
  expiresAtMs: number;
}

const FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_LIFETIME_MS = 3_600_000;
const MIN_FETCH_INTERVAL_MS = 60_000;
const MAX_AGE = /(?:^|,)\s*max-age=(\d+)/i;

function lifetimeMs(cacheControl: string | null): number {
  const maxAgeSeconds = cacheControl?.match(MAX_AGE)?.[1];
  if (maxAgeSeconds === undefined) return DEFAULT_LIFETIME_MS;
  return Math.max(Number(maxAgeSeconds) * 1000, MIN_FETCH_INTERVAL_MS);
}

function rsaSigningKey(jwk: unknown): { kid: string; key: KeyObject } | undefined {
  if (typeof jwk !== "object" || jwk === null) return undefined;
  const { kid, kty, use, alg } = jwk as Record<string, unknown>;
  if (typeof kid !== "string" || kty !== "RSA") return undefined;
  if ((use !== undefined && use !== "sig") || (alg !== undefined && alg !== "RS256")) return undefined;
  try {
    return { kid, key: createPublicKey({ key: jwk as JsonWebKey, format: "jwk" }) };
  } catch {
    return undefined;
  }
}

function signingKeys(body: unknown): Map<string, KeyObject> | undefined {
  const jwks = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(jwks)) return undefined;
  const keys = new Map<string, KeyObject>();
  for (const jwk of jwks) {
    const signingKey = rsaSigningKey(jwk);
    if (signingKey) keys.set(signingKey.kid, signingKey.key);
  }
  return keys;
}

async function downloadKeySet(url: string, fetchedAtMs: number): Promise<KeySet | undefined> {
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status !== 200) return undefined;
    const keys = signingKeys(await response.json());
    if (!keys) return undefined;
    return { keys, expiresAtMs: fetchedAtMs + lifetimeMs(response.headers.get("cache-control")) };
  } catch {
    return undefined;
  }
}

export class SigningKeyCache {
  private keySet: KeySet | undefined;
  private lastFetchAtMs = Number.NEGATIVE_INFINITY;
  private pendingFetch: Promise<void> | undefined;

  constructor(
    private readonly url: string,
    private readonly now: () => number,
  ) {}

  async keyFor(kid: string): Promise<KeyLookup> {
    const cachedKey = this.freshKeys()?.get(kid);
    if (cachedKey) return cachedKey;
    if (this.pendingFetch || this.mayFetch()) await this.refresh();
    const keys = this.freshKeys();
    if (!keys) return "unreachable";
    return keys.get(kid) ?? "unknown";
  }

  private freshKeys(): Map<string, KeyObject> | undefined {
    if (!this.keySet || this.now() >= this.keySet.expiresAtMs) return undefined;
    return this.keySet.keys;
  }

  private mayFetch(): boolean {
    return this.now() - this.lastFetchAtMs >= MIN_FETCH_INTERVAL_MS;
  }

  private refresh(): Promise<void> {
    this.pendingFetch ??= this.fetchKeySet().finally(() => {
      this.pendingFetch = undefined;
    });
    return this.pendingFetch;
  }

  private async fetchKeySet(): Promise<void> {
    this.lastFetchAtMs = this.now();
    const keySet = await downloadKeySet(this.url, this.lastFetchAtMs);
    if (keySet) this.keySet = keySet;
  }
}
