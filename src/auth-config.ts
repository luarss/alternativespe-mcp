import { type BearerAuthConfig, oidcConfigFromEnv } from "./auth.js";
import { isLoopbackHost } from "./loopback.js";
import { type ProtectedResource, publicUrlFromEnv } from "./protected-resource.js";

export interface HttpAuthConfig extends BearerAuthConfig {
  protectedResource?: ProtectedResource;
  connectorKey?: string;
}

const TRUST_CLOUD_RUN_IAM_VARIABLE = "ALTDMP_TRUST_CLOUD_RUN_IAM";
const CONNECTOR_KEY_VARIABLE = "ALTDMP_CONNECTOR_KEY";
const PUBLIC_URL_VARIABLE = "ALTDMP_PUBLIC_URL";

function trustCloudRunIamFromEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env[TRUST_CLOUD_RUN_IAM_VARIABLE];
  if (raw === undefined || raw === "" || raw === "0") return false;
  if (raw === "1") return true;
  throw new Error(`${TRUST_CLOUD_RUN_IAM_VARIABLE} must be 1 or unset, got "${raw}".`);
}

function connectorKeyFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env[CONNECTOR_KEY_VARIABLE];
  return raw === undefined || raw === "" ? undefined : raw;
}

function refuseSettingsWithoutOidc(settingNames: string[]): void {
  if (settingNames.length === 0) return;
  throw new Error(
    `Set the ALTDMP_OIDC_* variables to use ${settingNames.join(", ")}. Without them the server checks no tokens.`,
  );
}

function refuseTrustOnPublicService(publicSettingNames: string[]): void {
  if (publicSettingNames.length === 0) return;
  throw new Error(
    `${TRUST_CLOUD_RUN_IAM_VARIABLE} must not be set together with ${publicSettingNames.join(", ")}: ` +
      "a public service must never trust unverified Google tokens.",
  );
}

export function httpAuthConfigFromEnv(env: NodeJS.ProcessEnv): HttpAuthConfig | undefined {
  const oidc = oidcConfigFromEnv(env);
  const trustCloudRunIam = trustCloudRunIamFromEnv(env);
  const connectorKey = connectorKeyFromEnv(env);
  const publicUrl = publicUrlFromEnv(env);
  const publicSettingNames = [
    ...(publicUrl ? [PUBLIC_URL_VARIABLE] : []),
    ...(connectorKey ? [CONNECTOR_KEY_VARIABLE] : []),
  ];
  if (trustCloudRunIam) refuseTrustOnPublicService(publicSettingNames);
  if (!oidc) {
    refuseSettingsWithoutOidc([
      ...(trustCloudRunIam ? [TRUST_CLOUD_RUN_IAM_VARIABLE] : []),
      ...publicSettingNames,
    ]);
    return undefined;
  }
  return {
    oidc,
    trustCloudRunIam,
    connectorKey,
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

function yesOrNo(value: boolean): string {
  return value ? "yes" : "no";
}

export function authModeLine(config: HttpAuthConfig | undefined): string {
  return [
    `Auth mode: okta_check=${config ? config.oidc.issuer : "off"}`,
    `trust_cloud_run_iam=${yesOrNo(config?.trustCloudRunIam ?? false)}`,
    `connector_key=${yesOrNo(config?.connectorKey !== undefined)}`,
    `public_url=${config?.protectedResource?.resource ?? "none"}`,
  ].join(" ");
}
