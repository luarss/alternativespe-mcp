import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { ConnectorKeyRejectionReason } from "./auth.js";

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function presentedKey(headers: IncomingHttpHeaders): string | undefined {
  const header = headers["x-connector-key"];
  return Array.isArray(header) ? header[0] : header;
}

export function connectorKeyProblem(
  headers: IncomingHttpHeaders,
  expectedKey: string | undefined,
): ConnectorKeyRejectionReason | undefined {
  if (expectedKey === undefined) return undefined;
  const presented = presentedKey(headers);
  if (!presented) return "missing_connector_key";
  return timingSafeEqual(digest(presented), digest(expectedKey)) ? undefined : "wrong_connector_key";
}
