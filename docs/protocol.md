# CodeFree / SRDCloud Protocol Reference

This document specifies the production wire protocol simulated by `magpie-cfo` (provider ID `codefree`). Only the `prod` environment is supported; there is no `dev`/`test` switch or environment-variable mode.

## 1. Hardcoded Endpoints & Constants

Defined in [`src/constants.ts`](../src/constants.ts):

| Constant | Value |
| --- | --- |
| `PROD_BASE_URL` | `https://www.srdcloud.cn` |
| `PROD_CLIENT_ID` | `2542334461226y3rzqmr` |
| `OAUTH_AUTHORIZE_PATH` | `/login/oauth/authorize` |
| `OAUTH_REDIRECT_URI` | `https://www.srdcloud.cn/login/oauth-srdcloud-redirect` |
| `OAUTH_TOKEN_PATH` | `/api/usercenterbackend/oauth/access_token` |
| `OAUTH_USER_INFO_PATH` | `/api/usercenterbackend/user` |
| `CHAT_COMPLETIONS_PATH` | `/api/acbackend/codechat/v1/completions` |
| `MODELS_PATH_PREFIX` | `/api/acbackend/modelmgr/v1/clients/codefree-o/versions/` |
| `EMBEDDINGS_PATH` | `/api/aebackend/codefree-embedding-svc/v1/text-to-embedding-vector` |
| `DEFAULT_CLIENT_VERSION` | `1.8.0` (UI-configurable) |
| `DEFAULT_USER_AGENT` | `""` (UI-configurable; empty omits `User-Agent` so Bun uses its native UA) |

> `PROD_CLIENT_SECRET` and `SIGNING_SECRET_BASE64` are also hardcoded in `src/constants.ts` for OAuth refresh (`refresh_x_cf_token`) and HMAC-SHA256 signing. Do not add environment-variable overrides.

## 2. URL Rewriting & Origin Lock

`rewriteUpstreamUrl()` in [`src/fetch.ts`](../src/fetch.ts) unconditionally locks the origin to `https://www.srdcloud.cn` so CodeFree credentials and signatures can never be sent to any other host:

- `/chat/completions`, `/v1/chat/completions`, or `/api/acbackend/codechat/v1/completions` → `POST https://www.srdcloud.cn/api/acbackend/codechat/v1/completions`
- `/models`, `/v1/models`, or `/api/acbackend/modelmgr/v1/clients/codefree-o/versions/*` → `GET https://www.srdcloud.cn/api/acbackend/modelmgr/v1/clients/codefree-o/versions/<encodeURIComponent(clientVersion)>`
- `/embeddings`, `/v1/embeddings`, or `/api/aebackend/codefree-embedding-svc/v1/text-to-embedding-vector` → `POST https://www.srdcloud.cn/api/aebackend/codefree-embedding-svc/v1/text-to-embedding-vector`
- Any other path throws an error.

## 3. HMAC-SHA256 Request Signing

Implemented in [`src/signer.ts`](../src/signer.ts):

- Key: `Buffer.from(SIGNING_SECRET_BASE64, "base64")` (decoded once at module load).
- Timestamp: Unix seconds (`String(Math.floor(Date.now() / 1000))`).
- Nonce: fresh UUID v4 per attempt (`crypto.randomUUID()`).
- Payload (exact 4 lines, **no trailing newline**):

  ```text
  <METHOD_UPPERCASE>
  <APP_ID>
  <TIMESTAMP>
  <NONCE>
  ```

- Signature: `base64(HMAC-SHA256(key, payload))`.

## 4. Strict Outbound Header Whitelist

Implemented in [`src/headers.ts`](../src/headers.ts). Every outbound request **must** start from a fresh `new Headers()` instance. Inbound client headers are **never** copied or forwarded.

### Base headers (all signed endpoints)
| Header | Value |
| --- | --- |
| `X-Cf-Token` | Current `x_cf_token` access token |
| `userId` | Normalized user ID string (non-empty, non-`"0"`) |
| `projectId` | `"0"` |
| `X-Cf-AppId` | `PROD_CLIENT_ID` |
| `X-Cf-Timestamp` | Unix seconds string |
| `X-Cf-Nonce` | Fresh UUID v4 |
| `X-Cf-Signature` | Base64 HMAC-SHA256 signature |
| `User-Agent` | **Only** if `options.userAgent` is configured non-empty |

### Chat additions (`POST /api/acbackend/codechat/v1/completions`)
| Header | Value |
| --- | --- |
| `Content-Type` | `application/json` |
| `Accept` | `text/event-stream` when top-level `"stream": true`, else `application/json` |
| `X-Codefree-Quota-Schema` | `"1"` |
| `subService` | `codefree_o_chat` |
| `clientType` | `codefree-o` |
| `clientVersion` | `options.clientVersion` (default `"1.8.0"`) |
| `modelName` | Top-level `"model"` extracted from request body |
| `sessionId` | **Optional** — sourced solely from trusted Magpie `chat.headers` (`x-codefree-internal-session`) or `x-magpie-session`; omitted if empty |

### Models additions (`GET /api/acbackend/modelmgr/v1/clients/codefree-o/versions/<clientVersion>`)
- `Accept: application/json`

### Embeddings additions (`POST /api/aebackend/codefree-embedding-svc/v1/text-to-embedding-vector`)
- `Content-Type: application/json`
- `Accept: application/json`

### Forbidden (Never Forwarded)
Client-supplied headers such as `Authorization`, `x-api-key`, client `User-Agent`, `x-stainless-*`, `anthropic-*`, `x-magpie-*`, `Cookie`, `Referer`, `Origin`, or arbitrary `X-*` headers must never reach upstream.

## 5. Request Body & SSE Streaming Rules

- **Zero re-serialization**: Standard OpenAI Chat JSON bodies pass through untouched (`string`, `Uint8Array`, or `ArrayBuffer`). Do **not** inject or overwrite fields such as `chat_template_kwargs.enable_thinking`.
- **Single-pass metadata scan**: [`src/body.ts`](../src/body.ts) scans only top-level `"model"` and `"stream"` keys while skipping nested objects/arrays without allocating them.
- **Missing or invalid `model`**: Returns HTTP 400 OpenAI `invalid_request_error` locally (also rejects control characters `\r`, `\n`, `\0`) without calling upstream.
- **Zero-parse SSE passthrough**: Upstream responses (including `text/event-stream`) are returned directly without buffering or parsing SSE chunks (no quota parsing / no `auth.usage`).

## 6. Models Mapping

[`src/models.ts`](../src/models.ts) expects `{ optResult: 0, data: [...] }`:

- `id` / `api.id`: `modelName`
- `providerID`: `"codefree"`
- `name`: `displayName || modelName`
- `api.url`: `https://www.srdcloud.cn`
- `api.npm`: `"@ai-sdk/openai-compatible"`
- `limit`: `{ input: maxTokens || 80000, output: maxOutputTokens || 8000, context: maxTotalTokens || (input + output) }`
- `capabilities`: `temperature: true`, `reasoning: true`, `toolcall: true`, `attachment` & `input.image` = `(modelType === "multimodal")`, `interleaved: { field: "reasoning_content" }`
- `cost`: all zeros (`0`)
- `status`: `"active"`

## 7. 401 Retry Policy

- On HTTP `401`, drain the small error response body, invoke locked single-flight refresh (`failedAccessToken` checked to avoid double-rotating), rebuild headers with a fresh HMAC timestamp/nonce, and retry **at most once**.
- If refresh fails with HTTP `400` or `401`, return HTTP `401` with `X-Magpie-Sign-In: expired` (or rethrow `CodeFreeAuthError` with `signIn: "expired"` from `provider.models` / `auth.refresh`) so Magpie marks the account expired.
- If the retried upstream call still returns `401`, return it directly (no loop).
