import {
  DEFAULT_ACCESS_EXPIRES_IN_SEC,
  DEFAULT_REFRESH_EXPIRES_IN_SEC,
  OAUTH_REDIRECT_URI,
  OAUTH_TIMEOUT_MS,
  OAUTH_TOKEN_PATH,
  OAUTH_USER_INFO_PATH,
  PROD_BASE_URL,
  PROD_CLIENT_ID,
  PROD_CLIENT_SECRET,
  PROVIDER_ID,
  REFRESH_LEAD_MS,
} from "./constants.ts";
import type { CodeFreeOAuthAuth, FetchLike, ParsedToken, PluginClientLike } from "./types.ts";
import { CodeFreeAuthError, isOAuthAuth, isRecord } from "./types.ts";

export interface OAuthHttpDeps {
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  userAgent?: string;
}

export interface EnsureValidAuthOptions {
  force?: boolean;
  failedAccessToken?: string;
  signal?: AbortSignal;
}

export interface AuthRefresher {
  ensureValidAuth: (options?: EnsureValidAuthOptions) => Promise<CodeFreeOAuthAuth>;
}

const USER_ID_KEYS = ["id", "userId", "user_id", "uid"] as const;
const REFRESH_TOKEN_KEYS = [
  "x_cf_refresh_token",
  "refresh_token",
  "refresh_cf_token",
  "cf_token_refresh_token",
] as const;
const EXPIRES_IN_KEYS = ["x_cf_token_expires_in", "cf_token_expires_in", "expires_in"] as const;
const REFRESH_EXPIRES_IN_KEYS = [
  "x_cf_refresh_token_expires_in",
  "refresh_token_expires_in",
  "refresh_cf_token_expires_in",
  "cf_token_refresh_token_expires_in",
] as const;
const INT_STRING_RE = /^\d+$/;

function createTimeoutSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(OAUTH_TIMEOUT_MS);
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
}

function buildOAuthHeaders(params: {
  contentType?: string;
  authorization?: string;
  userAgent?: string;
}): Headers {
  const headers = new Headers();
  if (params.authorization) headers.set("Authorization", params.authorization);
  if (params.contentType) headers.set("Content-Type", params.contentType);
  headers.set("Accept", "application/json");
  if (params.userAgent) headers.set("User-Agent", params.userAgent);
  return headers;
}

async function postOAuthForm(form: URLSearchParams, deps?: OAuthHttpDeps): Promise<Response> {
  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
  return fetchImpl(`${PROD_BASE_URL}${OAUTH_TOKEN_PATH}`, {
    method: "POST",
    headers: buildOAuthHeaders({
      contentType: "application/x-www-form-urlencoded",
      userAgent: deps?.userAgent,
    }),
    body: form.toString(),
    redirect: "manual",
    signal: createTimeoutSignal(deps?.signal),
  });
}

function firstNonEmptyString(raw: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = raw[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return "";
}

function firstPositiveInt(
  raw: Record<string, unknown>,
  keys: readonly string[],
  fallback: number,
): number {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      return value;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (INT_STRING_RE.test(trimmed)) {
        const parsed = Number.parseInt(trimmed, 10);
        if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
      }
    }
  }
  return fallback;
}

export function normalizeUserId(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed && trimmed !== "0" ? trimmed : "";
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return "";
}

export function extractUserId(raw: Record<string, unknown>): string {
  for (const key of USER_ID_KEYS) {
    const id = normalizeUserId(raw[key]);
    if (id) return id;
  }
  return "";
}

export function resolveAuthUserId(auth: CodeFreeOAuthAuth): string {
  return normalizeUserId(auth.userId) || normalizeUserId(auth.uid);
}

function withNormalizedUserId(auth: CodeFreeOAuthAuth, userId: string): CodeFreeOAuthAuth {
  return auth.userId === userId ? auth : { ...auth, userId };
}

export function parseTokenResponseQn(raw: Record<string, unknown>): ParsedToken {
  let cfToken = firstNonEmptyString(raw, ["x_cf_token", "cf_token"]);
  if (!cfToken && raw.token_type === "cf_token" && typeof raw.access_token === "string") {
    cfToken = raw.access_token.trim();
  }
  if (!cfToken) {
    throw new CodeFreeAuthError("CodeFree token response missing x_cf_token");
  }

  const refreshCfToken = firstNonEmptyString(raw, REFRESH_TOKEN_KEYS);
  if (!refreshCfToken) {
    throw new CodeFreeAuthError("CodeFree token response missing x_cf_refresh_token");
  }

  return {
    cfToken,
    expiresIn: firstPositiveInt(raw, EXPIRES_IN_KEYS, DEFAULT_ACCESS_EXPIRES_IN_SEC),
    refreshCfToken,
    refreshCfTokenExpiresIn: firstPositiveInt(
      raw,
      REFRESH_EXPIRES_IN_KEYS,
      DEFAULT_REFRESH_EXPIRES_IN_SEC,
    ),
    userId: extractUserId(raw),
  };
}

async function parseJsonObject(
  response: Response,
  label: string,
): Promise<Record<string, unknown>> {
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new CodeFreeAuthError(`Invalid JSON in ${label}`, { cause: err });
  }
  if (!isRecord(parsed)) {
    throw new CodeFreeAuthError(`Expected JSON object in ${label}`);
  }
  return parsed;
}

export async function fetchUserInfo(
  accessToken: string,
  deps?: OAuthHttpDeps,
): Promise<ParsedToken> {
  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
  const response = await fetchImpl(`${PROD_BASE_URL}${OAUTH_USER_INFO_PATH}`, {
    method: "GET",
    headers: buildOAuthHeaders({
      authorization: `Bearer ${accessToken}`,
      userAgent: deps?.userAgent,
    }),
    redirect: "manual",
    signal: createTimeoutSignal(deps?.signal),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    if (response.status === 401) {
      throw new CodeFreeAuthError("CodeFree user info request unauthorized (HTTP 401)", {
        status: 401,
        signIn: "expired",
      });
    }
    throw new CodeFreeAuthError(
      `CodeFree user info request failed (HTTP ${response.status}): ${body}`,
      { status: response.status },
    );
  }

  return parseTokenResponseQn(await parseJsonObject(response, "CodeFree user info response"));
}

export async function exchangeAuthorizationCode(
  params: { code: string; codeVerifier: string },
  deps?: OAuthHttpDeps,
): Promise<ParsedToken> {
  const code = params.code.trim();
  if (!code) {
    throw new CodeFreeAuthError("Authorization code is empty");
  }

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: PROD_CLIENT_ID,
    code,
    redirect_uri: OAUTH_REDIRECT_URI,
    code_verifier: params.codeVerifier,
  });

  const response = await postOAuthForm(form, deps);
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new CodeFreeAuthError(
      `CodeFree token exchange failed (HTTP ${response.status}): ${body}`,
      { status: response.status },
    );
  }

  const raw = await parseJsonObject(response, "CodeFree token exchange response");

  // Hf path: standard OAuth access_token (NOT cf_token) → fetch /user for x_cf_token fields.
  if (typeof raw.access_token === "string" && raw.token_type !== "cf_token") {
    const accessToken = raw.access_token.trim();
    if (!accessToken) {
      throw new CodeFreeAuthError("CodeFree OAuth token response contains empty access_token");
    }
    const tokenUserId = extractUserId(raw);
    const parsed = await fetchUserInfo(accessToken, deps);
    const userId = tokenUserId || normalizeUserId(parsed.userId);
    if (!userId) {
      throw new CodeFreeAuthError("CodeFree token and user info responses missing valid userId", {
        signIn: "expired",
      });
    }
    parsed.userId = userId;
    return parsed;
  }

  // Qn path: x_cf_token / cf_token string or token_type === "cf_token".
  if (
    typeof raw.x_cf_token === "string" ||
    typeof raw.cf_token === "string" ||
    raw.token_type === "cf_token"
  ) {
    const parsed = parseTokenResponseQn(raw);
    if (!normalizeUserId(parsed.userId)) {
      const info = await fetchUserInfo(parsed.cfToken, deps);
      parsed.userId = info.userId;
    }
    const userId = normalizeUserId(parsed.userId);
    if (!userId) {
      throw new CodeFreeAuthError("CodeFree token and user info responses missing valid userId", {
        signIn: "expired",
      });
    }
    parsed.userId = userId;
    return parsed;
  }

  throw new CodeFreeAuthError("CodeFree OAuth token response missing access_token");
}

export async function refreshAccessToken(
  refreshToken: string,
  deps?: OAuthHttpDeps,
): Promise<ParsedToken> {
  const token = refreshToken.trim();
  if (!token) {
    throw new CodeFreeAuthError("Missing CodeFree refresh token", { signIn: "expired" });
  }

  const form = new URLSearchParams({
    grant_type: "refresh_x_cf_token",
    client_id: PROD_CLIENT_ID,
    x_cf_refresh_token: token,
    client_secret: PROD_CLIENT_SECRET,
  });

  const response = await postOAuthForm(form, deps);
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    if (response.status === 400 || response.status === 401) {
      throw new CodeFreeAuthError(
        `CodeFree refresh token expired or invalid (HTTP ${response.status}): ${body}`,
        { status: response.status, signIn: "expired" },
      );
    }
    throw new CodeFreeAuthError(
      `CodeFree token refresh failed (HTTP ${response.status}): ${body}`,
      { status: response.status },
    );
  }

  return parseTokenResponseQn(await parseJsonObject(response, "CodeFree token refresh response"));
}

export function toAuthRecord(
  pt: ParsedToken,
  nowMs: number = Date.now(),
  previous?: Partial<CodeFreeOAuthAuth>,
): CodeFreeOAuthAuth {
  const userId =
    normalizeUserId(pt.userId) ||
    normalizeUserId(previous?.userId) ||
    normalizeUserId(previous?.uid);
  if (!userId) {
    throw new CodeFreeAuthError("CodeFree credentials missing valid userId", {
      signIn: "expired",
    });
  }

  const refresh = pt.refreshCfToken || previous?.refresh || "";
  if (!refresh) {
    throw new CodeFreeAuthError("CodeFree credentials missing refresh token", {
      signIn: "expired",
    });
  }

  return {
    type: "oauth",
    access: pt.cfToken,
    refresh,
    expires: nowMs + pt.expiresIn * 1000,
    refreshExpires: nowMs + pt.refreshCfTokenExpiresIn * 1000,
    userId,
    uid: userId,
    accountId: userId,
    name: `CodeFree (${userId})`,
    clientId: PROD_CLIENT_ID,
    baseUrl: PROD_BASE_URL,
  };
}

export async function refreshAuthRecord(
  current: CodeFreeOAuthAuth,
  deps?: OAuthHttpDeps & { now?: () => number },
): Promise<CodeFreeOAuthAuth> {
  if (!current.refresh) {
    throw new CodeFreeAuthError("CodeFree refresh token is missing; please sign in again", {
      signIn: "expired",
    });
  }
  const pt = await refreshAccessToken(current.refresh, deps);
  if (!normalizeUserId(pt.userId) && !resolveAuthUserId(current)) {
    const info = await fetchUserInfo(pt.cfToken, deps);
    pt.userId = info.userId;
  }
  return toAuthRecord(pt, (deps?.now ?? Date.now)(), current);
}

function isFresh(auth: CodeFreeOAuthAuth, nowMs: number): boolean {
  return (
    Boolean(auth.access) &&
    Number.isFinite(auth.expires) &&
    auth.expires - nowMs > REFRESH_LEAD_MS &&
    Boolean(resolveAuthUserId(auth))
  );
}

export function createAuthRefresher(deps: {
  getAuth: () => Promise<unknown>;
  client?: PluginClientLike;
  fetchImpl?: FetchLike;
  userAgent?: string;
  now?: () => number;
}): AuthRefresher {
  const now = deps.now ?? Date.now;
  const inflight = new Map<string, Promise<CodeFreeOAuthAuth>>();
  // Only short-circuit a 401 retry when this exact failedAccessToken was already rotated here.
  let lastRotation: { fromAccess: string; to: CodeFreeOAuthAuth } | null = null;

  async function refreshLocked(
    stored: unknown,
    opts?: EnsureValidAuthOptions,
  ): Promise<CodeFreeOAuthAuth> {
    const currentRaw = isOAuthAuth(stored) ? stored : await deps.getAuth();
    if (!isOAuthAuth(currentRaw)) {
      throw new CodeFreeAuthError("Not signed in to CodeFree", { signIn: "expired" });
    }

    const currentUserId = resolveAuthUserId(currentRaw);
    // If another process/caller already rotated the token since the 401 left, reuse it.
    if (
      opts?.failedAccessToken &&
      currentRaw.access &&
      currentRaw.access !== opts.failedAccessToken &&
      currentUserId
    ) {
      return withNormalizedUserId(currentRaw, currentUserId);
    }

    if (opts?.failedAccessToken && lastRotation?.fromAccess === opts.failedAccessToken) {
      return lastRotation.to;
    }

    if (!opts?.force && isFresh(currentRaw, now())) {
      return withNormalizedUserId(currentRaw, currentUserId);
    }

    const updated = await refreshAuthRecord(currentRaw, {
      fetchImpl: deps.fetchImpl,
      userAgent: deps.userAgent,
      signal: opts?.signal,
      now,
    });
    lastRotation = { fromAccess: currentRaw.access, to: updated };

    try {
      await deps.client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: updated });
    } catch (err) {
      await deps.client?.app
        ?.log?.({
          body: {
            service: "magpie-cfo",
            level: "warn",
            message: `Failed to persist refreshed CodeFree credentials: ${err instanceof Error ? err.message : String(err)}`,
          },
        })
        .catch(() => {});
    }

    return updated;
  }

  async function ensureValidAuth(opts?: EnsureValidAuthOptions): Promise<CodeFreeOAuthAuth> {
    const initialRaw = await deps.getAuth();
    if (!isOAuthAuth(initialRaw)) {
      throw new CodeFreeAuthError("Not signed in to CodeFree", { signIn: "expired" });
    }

    if (!opts?.force && isFresh(initialRaw, now())) {
      return withNormalizedUserId(initialRaw, resolveAuthUserId(initialRaw));
    }

    if (opts?.failedAccessToken && lastRotation?.fromAccess === opts.failedAccessToken) {
      return lastRotation.to;
    }

    const lockFn = deps.client?.auth?.lock;
    if (typeof lockFn === "function") {
      let ran = false;
      const lockedResult = await lockFn({ path: { id: PROVIDER_ID } }, async (stored) => {
        ran = true;
        return refreshLocked(stored, opts);
      });
      if (ran && lockedResult) {
        return lockedResult;
      }
    }

    // OpenCode 1.x / 2.x or older Magpie stub where auth.lock is absent or never invokes fn.
    const key = resolveAuthUserId(initialRaw) || initialRaw.refresh || "default";
    const existing = inflight.get(key);
    if (existing) return existing;

    const promise = refreshLocked(undefined, opts).finally(() => {
      inflight.delete(key);
    });
    inflight.set(key, promise);
    return promise;
  }

  return { ensureValidAuth };
}
