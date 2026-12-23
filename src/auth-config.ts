import { type BearerAuthConfig, oidcConfigFromEnv } from "./auth.js";
import { serviceTokenConfigFromEnv } from "./google.js";
import { isLoopbackHost } from "./loopback.js";
import { type ProtectedResource, publicUrlFromEnv } from "./protected-resource.js";

export interface HttpAuthConfig extends BearerAuthConfig {
  protectedResource?: ProtectedResource;
}

function refuseSettingsWithoutOidc(settingNames: string[]): void {
  if (settingNames.length === 0) return;
  throw new Error(
    `Set the ALTDMP_OIDC_* variables to use ${settingNames.join(", ")}. Without them the server checks no tokens.`,
  );
}

export function httpAuthConfigFromEnv(env: NodeJS.ProcessEnv): HttpAuthConfig | undefined {
  const oidc = oidcConfigFromEnv(env);
  const serviceTokens = serviceTokenConfigFromEnv(env);
  const publicUrl = publicUrlFromEnv(env);
  if (!oidc) {
    refuseSettingsWithoutOidc([
      ...(serviceTokens ? ["ALTDMP_SERVICE_AUDIENCE", "ALTDMP_SERVICE_CALLERS"] : []),
      ...(publicUrl ? ["ALTDMP_PUBLIC_URL"] : []),
    ]);
    return undefined;
  }
  return {
    oidc,
    serviceTokens,
    protectedResource: publicUrl ? { resource: publicUrl, authorizationServer: oidc.issuer } : undefined,
  };
}

export function refuseUnauthenticatedPublicHost(host: string, config: HttpAuthConfig | undefined): void {
  if (config || isLoopbackHost(host)) return;
  throw new Error(
    `Refusing to serve HTTP on ${host} without ALTDMP_OIDC_*. Set ALTDMP_OIDC_ISSUER, ` +
      "ALTDMP_OIDC_CLIENT_ID and ALTDMP_OIDC_CLIENT_SECRET, or bind HOST to 127.0.0.1, localhost or ::1.",
  );
}
