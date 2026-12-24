import { extractChatMeta } from "./body.ts";
import {
  CHAT_COMPLETIONS_PATH,
  EMBEDDINGS_PATH,
  INTERNAL_SESSION_HEADER,
  MAGPIE_SESSION_HEADER,
  MAGPIE_SIGN_IN_HEADER,
  MODELS_LAZY_TIMEOUT_MS,
  MODELS_PATH_PREFIX,
  PROD_BASE_URL,
} from "./constants.ts";
import { buildChatHeaders, buildEmbeddingsHeaders, buildModelsHeaders } from "./headers.ts";
import { fetchCodeFreeModelsWithMeta } from "./models.ts";
import type { AuthRefresher } from "./oauth.ts";
import { createAuthRefresher, resolveAuthUserId } from "./oauth.ts";
import { buildModelsPath, hasControlChars } from "./options.ts";
import type { ModelThinkingCache } from "./thinking.ts";
import { makeThinkingCacheKey, normalizeChatThinkingBody } from "./thinking.ts";
import type {
  CodeFreeOAuthAuth,
  FetchLike,
  PluginClientLike,
  ResolvedPluginOptions,
} from "./types.ts";
import { CodeFreeAuthError } from "./types.ts";

/**
 * Unconditionally rewrites known OpenAI-compatible or CodeFree paths to PROD_BASE_URL
 * so CodeFree credentials and HMAC signatures can never be sent to another host.
 */
export function rewriteUpstreamUrl(
  input: string | URL | Request,
  clientVersion: string,
): { kind: "chat" | "models" | "embeddings"; url: string } {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid request URL: ${raw}`);
  }

  const pathname =
    parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
  if (
    pathname === "/chat/completions" ||
    pathname === "/v1/chat/completions" ||
    pathname === CHAT_COMPLETIONS_PATH
  ) {
    return { kind: "chat", url: `${PROD_BASE_URL}${CHAT_COMPLETIONS_PATH}` };
  }
  if (
    pathname === "/models" ||
    pathname === "/v1/models" ||
    pathname.startsWith(MODELS_PATH_PREFIX)
  ) {
    return { kind: "models", url: `${PROD_BASE_URL}${buildModelsPath(clientVersion)}` };
  }
  if (pathname === "/embeddings" || pathname === "/v1/embeddings" || pathname === EMBEDDINGS_PATH) {
    return { kind: "embeddings", url: `${PROD_BASE_URL}${EMBEDDINGS_PATH}` };
  }

  throw new Error(`Unsupported CodeFree upstream path: ${pathname}`);
}

function readHeaderCaseInsensitive(source: HeadersInit | undefined, name: string): string | null {
  if (!source) return null;
  if (source instanceof Headers) {
    return source.get(name);
  }
  const lower = name.toLowerCase();
  if (Array.isArray(source)) {
    for (const [k, v] of source) {
      if (k.toLowerCase() === lower) return v;
    }
    return null;
  }
  for (const [k, v] of Object.entries(source)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function readTrustedSessionId(
  input: string | URL | Request,
  init?: RequestInit,
): string | undefined {
  const reqHeaders = input instanceof Request ? input.headers : null;
  const internalVal =
    readHeaderCaseInsensitive(init?.headers, INTERNAL_SESSION_HEADER) ??
    reqHeaders?.get(INTERNAL_SESSION_HEADER) ??
    null;

  // When our chat.headers hook ran, its marker is authoritative (even empty string).
  const candidate =
    internalVal !== null
      ? internalVal
      : (readHeaderCaseInsensitive(init?.headers, MAGPIE_SESSION_HEADER) ??
        reqHeaders?.get(MAGPIE_SESSION_HEADER) ??
        "");
  const trimmed = candidate.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    return undefined;
  }
  return trimmed;
}

type ReplayableBody = string | Uint8Array<ArrayBuffer> | ArrayBuffer | undefined;

async function readStreamToBytes(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function normalizeBody(
  input: string | URL | Request,
  init: RequestInit | undefined,
  method: string,
): Promise<ReplayableBody> {
  if (method === "GET" || method === "HEAD") {
    return undefined;
  }

  const rawBody = init && "body" in init ? init.body : undefined;
  if (rawBody !== undefined) {
    if (rawBody === null) return undefined;
    if (typeof rawBody === "string" || rawBody instanceof ArrayBuffer) {
      return rawBody;
    }
    if (ArrayBuffer.isView(rawBody)) {
      if (rawBody.buffer instanceof ArrayBuffer) {
        return new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
      }
      const copy = new Uint8Array(new ArrayBuffer(rawBody.byteLength));
      copy.set(new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength));
      return copy;
    }
    if (rawBody instanceof ReadableStream) {
      return readStreamToBytes(rawBody);
    }
    return undefined;
  }

  if (input instanceof Request && input.body !== null) {
    return input.arrayBuffer();
  }
  return undefined;
}

function jsonErrorResponse(
  status: number,
  type: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

export function createCodeFreeFetch(deps: {
  getAuth: () => Promise<unknown>;
  options: ResolvedPluginOptions;
  client?: PluginClientLike;
  refresher?: AuthRefresher;
  thinkingCache?: ModelThinkingCache;
  fetchImpl?: FetchLike;
  now?: () => number;
  randomUUID?: () => string;
}): FetchLike {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const refresher =
    deps.refresher ??
    createAuthRefresher({
      getAuth: deps.getAuth,
      client: deps.client,
      fetchImpl,
      userAgent: deps.options.userAgent,
      now: deps.now,
    });

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = rewriteUpstreamUrl(input, deps.options.clientVersion);
    const req = input instanceof Request ? input : null;
    const method = (
      init?.method ??
      req?.method ??
      (target.kind === "models" ? "GET" : "POST")
    ).toUpperCase();
    const signal = init?.signal ?? req?.signal ?? undefined;
    const sessionId = target.kind === "chat" ? readTrustedSessionId(input, init) : undefined;
    const body = await normalizeBody(input, init, method);

    let chatModel = "";
    let chatStream = false;
    let chatHasThinkingFields = false;
    if (target.kind === "chat") {
      const meta = extractChatMeta(body);
      if (!meta.model || hasControlChars(meta.model)) {
        return jsonErrorResponse(
          400,
          "invalid_request_error",
          !meta.model
            ? "Missing required 'model' field in request body"
            : "Invalid control characters in 'model' field",
        );
      }
      chatModel = meta.model;
      chatStream = meta.stream;
      chatHasThinkingFields = meta.hasThinkingFields;
    }

    let outboundBody: ReplayableBody = body;

    const sendOnce = (auth: CodeFreeOAuthAuth): Promise<Response> => {
      const base = {
        token: auth.access,
        userId: resolveAuthUserId(auth),
        userAgent: deps.options.userAgent,
        now: deps.now,
        randomUUID: deps.randomUUID,
      };
      const headers =
        target.kind === "chat"
          ? buildChatHeaders({
              ...base,
              modelName: chatModel,
              stream: chatStream,
              clientVersion: deps.options.clientVersion,
              sessionId,
            })
          : target.kind === "models"
            ? buildModelsHeaders(base)
            : buildEmbeddingsHeaders(base);
      return fetchImpl(target.url, { method, headers, body: outboundBody, signal });
    };

    let auth: CodeFreeOAuthAuth;
    try {
      auth = await refresher.ensureValidAuth({ force: false, signal });
    } catch (err) {
      if (err instanceof CodeFreeAuthError && err.signIn === "expired") {
        return jsonErrorResponse(401, "authentication_error", err.message, {
          [MAGPIE_SIGN_IN_HEADER]: "expired",
        });
      }
      throw err;
    }

    if (target.kind === "chat" && deps.thinkingCache) {
      let resolved: Awaited<ReturnType<ModelThinkingCache["resolve"]>>;
      try {
        resolved = await deps.thinkingCache.resolve({
          key: makeThinkingCacheKey(resolveAuthUserId(auth), deps.options.clientVersion),
          model: chatModel,
          load: () =>
            fetchCodeFreeModelsWithMeta({
              options: deps.options,
              refresher,
              fetchImpl,
              signal,
              timeoutMs: MODELS_LAZY_TIMEOUT_MS,
              now: deps.now,
              randomUUID: deps.randomUUID,
            }),
        });
      } catch (err) {
        if (err instanceof CodeFreeAuthError && err.signIn === "expired") {
          return jsonErrorResponse(401, "authentication_error", err.message, {
            [MAGPIE_SIGN_IN_HEADER]: "expired",
          });
        }
        throw err;
      }

      if (resolved.auth) {
        auth = resolved.auth;
      }

      const normalized = normalizeChatThinkingBody({
        body,
        hasThinkingFields: chatHasThinkingFields,
        model: chatModel,
        known: resolved.known,
        thinking: resolved.thinking,
      });
      if (normalized.action === "reject") {
        return jsonErrorResponse(400, "invalid_request_error", normalized.message);
      }
      if (normalized.action === "rewrite") {
        outboundBody = normalized.body;
      }
    }

    const response = await sendOnce(auth);
    if (response.status !== 401) {
      return response;
    }

    const errContentType = response.headers.get("content-type") ?? "application/json";
    const errText = await response.text().catch(() => "");

    let refreshed: CodeFreeOAuthAuth;
    try {
      refreshed = await refresher.ensureValidAuth({
        force: true,
        failedAccessToken: auth.access,
        signal,
      });
    } catch (err) {
      if (err instanceof CodeFreeAuthError && err.signIn === "expired") {
        const bodyText =
          errText ||
          JSON.stringify({
            error: {
              message: "CodeFree authentication expired; please sign in again",
              type: "authentication_error",
            },
          });
        return new Response(bodyText, {
          status: 401,
          headers: { "Content-Type": errContentType, [MAGPIE_SIGN_IN_HEADER]: "expired" },
        });
      }
      return new Response(errText, {
        status: 401,
        headers: { "Content-Type": errContentType },
      });
    }

    return sendOnce(refreshed);
  };
}
