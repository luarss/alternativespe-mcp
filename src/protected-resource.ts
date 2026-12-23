import { secureUrl } from "./secure-url.js";

export interface ProtectedResource {
  resource: string;
  authorizationServer: string;
}

export interface ProtectedResourceDocument {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
}

const PUBLIC_URL_VARIABLE = "ALTDMP_PUBLIC_URL";
const METADATA_PATH = "/.well-known/oauth-protected-resource";
const METADATA_PATHS = new Set([METADATA_PATH, `${METADATA_PATH}/mcp`]);
const SCOPES = ["openid", "profile", "email"];
const LEGACY_CHALLENGE = 'Bearer error="invalid_token"';

export function publicUrlFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env[PUBLIC_URL_VARIABLE];
  if (!raw) return undefined;
  if (secureUrl(PUBLIC_URL_VARIABLE, raw).hash !== "") {
    throw new Error(`${PUBLIC_URL_VARIABLE} must not contain a fragment, got "${raw}".`);
  }
  return raw;
}

export function isMetadataPath(path: string): boolean {
  return METADATA_PATHS.has(path);
}

export function metadataDocument(protectedResource: ProtectedResource): ProtectedResourceDocument {
  return {
    resource: protectedResource.resource,
    authorization_servers: [protectedResource.authorizationServer],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
  };
}

export function bearerChallenge(
  protectedResource: ProtectedResource | undefined,
  tokenWasSent: boolean,
): string {
  if (!protectedResource) return LEGACY_CHALLENGE;
  const metadataUrl = `${new URL(protectedResource.resource).origin}${METADATA_PATH}`;
  const pointer = `Bearer resource_metadata="${metadataUrl}"`;
  return tokenWasSent ? `${pointer}, error="invalid_token"` : pointer;
}
