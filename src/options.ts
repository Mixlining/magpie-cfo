import { DEFAULT_CLIENT_VERSION, DEFAULT_USER_AGENT, MODELS_PATH_PREFIX } from "./constants.ts";
import type { ResolvedPluginOptions } from "./types.ts";
import { isRecord } from "./types.ts";

const CONTROL_CHARS_RE = /[\r\n\0]/;
const INVALID_VERSION_CHARS_RE = /[/\\?#]/;

export function hasControlChars(value: string): boolean {
  return CONTROL_CHARS_RE.test(value);
}

export function isValidClientVersion(value: string): boolean {
  return (
    Boolean(value) &&
    !CONTROL_CHARS_RE.test(value) &&
    !INVALID_VERSION_CHARS_RE.test(value) &&
    !value.includes("..")
  );
}

export function resolvePluginOptions(raw?: unknown): ResolvedPluginOptions {
  const obj = isRecord(raw) ? raw : {};

  let clientVersion = DEFAULT_CLIENT_VERSION;
  if (typeof obj.clientVersion === "string") {
    const trimmed = obj.clientVersion.trim();
    if (isValidClientVersion(trimmed)) {
      clientVersion = trimmed;
    }
  }

  let userAgent = DEFAULT_USER_AGENT;
  if (typeof obj.userAgent === "string") {
    const trimmed = obj.userAgent.trim();
    if (trimmed && !hasControlChars(trimmed)) {
      userAgent = trimmed;
    }
  }

  return { clientVersion, userAgent };
}

export function buildModelsPath(clientVersion: string): string {
  const safeVersion = isValidClientVersion(clientVersion) ? clientVersion : DEFAULT_CLIENT_VERSION;
  return `${MODELS_PATH_PREFIX}${encodeURIComponent(safeVersion)}`;
}
