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
| `DEFAULT_CLIENT_VERSION` | `1.13.0` (UI-configurable) |
| `DEFAULT_USER_AGENT` | `CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14` (UI-configurable; explicit empty string omits `User-Agent` so Bun uses its native UA) |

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
| `clientVersion` | `options.clientVersion` (default `"1.13.0"`) |
| `modelName` | Top-level `"model"` extracted from request body |
| `sessionId` | **Optional** — sourced solely from trusted Magpie `chat.headers` (`x-codefree-internal-session`) or `x-magpie-session`; omitted if empty |

### Models additions (`GET /api/acbackend/modelmgr/v1/clients/codefree-o/versions/<clientVersion>`)
- `Accept: application/json`

### Embeddings additions (`POST /api/aebackend/codefree-embedding-svc/v1/text-to-embedding-vector`)
- `Content-Type: application/json`
- `Accept: application/json`

### Forbidden (Never Forwarded)
Client-supplied headers such as `Authorization`, `x-api-key`, client `User-Agent`, `x-stainless-*`, `anthropic-*`, `x-magpie-*`, `Cookie`, `Referer`, `Origin`, or arbitrary `X-*` headers must never reach upstream.

## 5. Request Body, Thinking Normalization & SSE Streaming Rules

- **Minimal-touch conditional rewrite**:
  - **Zero-parse fast path**: For known LEGACY models (no upstream `thinking` metadata) when the request body contains no top-level thinking/effort keys, or when cache resolution degrades on `/models` failure, the raw body (`string`, `Uint8Array`, or `ArrayBuffer`) passes through untouched.
  - **Single-pass metadata scan**: [`src/body.ts`](../src/body.ts) scans top-level `"model"`, `"stream"`, and thinking/effort keys (`"reasoning_effort"`, `"reasoning"`, `"chat_template_kwargs"`, `"enable_thinking"`, `"thinking"`) without allocating nested objects/arrays.
  - **CodeFree wire format**: CodeFree `/api/acbackend/codechat/v1/completions` reads thinking controls from `chat_template_kwargs` (`{ enable_thinking: true, reasoning_effort: "<effort>" }`, `{ enable_thinking: true }`, or `{ enable_thinking: false }`), NOT top-level `reasoning_effort`. Unsupported or invalid `chat_template_kwargs.reasoning_effort` values cause upstream HTTP `400 Bad Request`.
  - **Unrelated custom keys preserved**: When rewriting, unrelated custom keys inside `chat_template_kwargs` are preserved, and consumed top-level thinking keys (`reasoning_effort`, `enable_thinking`, `thinking`, `reasoning.effort`, `reasoning.enabled`) are stripped.
- **Missing or invalid `model`**: Returns HTTP 400 OpenAI `invalid_request_error` locally (also rejects control characters `\r`, `\n`, `\0`) without calling upstream.
- **Zero-parse SSE passthrough**: Upstream responses (including `text/event-stream`) are returned directly without buffering or parsing SSE chunks (no quota parsing / no `auth.usage`).

### Thinking Normalization & Effort Auto-Correction Flow

Implemented in [`src/thinking.ts`](../src/thinking.ts) using a per-account + `clientVersion` shared `ModelThinkingCache` (TTL `10m`, cold-start single-flight lazy `GET /models` with `5s` timeout, `60s` failure cooldown, `60s` unknown-model recheck cooldown).

```mermaid
flowchart TD
    A["POST /chat/completions"] --> B["extractChatMeta(): model, stream, hasThinkingFields"]
    B --> C{"Valid model?"}
    C -- No --> R400["Local HTTP 400 invalid_request_error"]
    C -- Yes --> D["ModelThinkingCache.resolve(userId:clientVersion, model)"]
    D --> E{"Cache fresh & model known?"}
    E -- Yes --> G["Resolved thinking config"]
    E -- "Miss / Expired / Unknown (cooldown OK)" --> F["Single-flight GET /models (5s timeout, 60s cooldown)"]
    F -- OK --> G
    F -- "Error (not expired)" --> H["Stale entry fallback or degraded (known=false)"]
    H --> I{"known?"}
    G --> I
    I -- No --> PT["Pass original body untouched"]
    I -- Yes --> J{"Has thinking config?"}
    J -- "No (LEGACY)" --> K{"hasThinkingFields?"}
    K -- No --> PT
    K -- Yes --> L["Strip reasoning_effort / reasoning.effort / ctk.reasoning_effort"]
    L --> RW["Send minimal rewritten body"]
    J -- Yes --> M["Extract intent: 1. reasoning_effort/reasoning.effort -> 2. disable flags -> 3. ctk.reasoning_effort -> 4. enable flags -> 5. unspecified"]
    M --> N{"Intent mode"}
    N -- disable --> O{"switchable?"}
    O -- No --> R400
    O -- Yes --> P["ctk: { enable_thinking: false }"]
    N -- enable --> Q{"Has efforts?"}
    Q -- No --> S["ctk: { enable_thinking: true }"]
    Q -- Yes --> T["fitThinkingEffort(): alias -> exact -> nearest on EFFORT_SCALE (tie rounds up) -> unrecognized=highest"]
    N -- unspecified --> U{"defaultEffort === null & switchable?"}
    U -- Yes --> P
    U -- No --> V{"Has efforts?"}
    V -- Yes --> W["Use highest supported effort"]
    V -- No --> S
    P --> RW
    S --> RW
    T --> RW
    W --> RW
```

- **Precedence**:
  1. Top-level `reasoning_effort` or `reasoning.effort` (`none`/`off`/`disabled` → disable; otherwise enable with effort).
  2. Explicit disable flags (`chat_template_kwargs.enable_thinking: false`, `enable_thinking: false`, `thinking.type: "disabled"`, `reasoning.enabled: false`).
  3. `chat_template_kwargs.reasoning_effort` (`none`/`off`/`disabled` → disable; otherwise enable with effort).
  4. Explicit enable flags without effort (`enable_thinking: true`, `thinking.type: "enabled" | "adaptive"`, `reasoning.enabled: true`).
  5. Unspecified (`defaultEffort === null && switchable` → disable; otherwise enable at highest supported effort).
- **Effort scale & tie-breaking**: `minimal < low < medium < high < xhigh < max < ultra` (aliases: `extra_high`/`extra-high → xhigh`, `med → medium`, `maximum → max`). Ties round **up** (e.g., `medium` on `low/high/max` → `high`; `high` on `low/medium/xhigh` → `xhigh`). Unrecognized or non-string effort values fall back to the **highest** supported effort.
- **Disabling non-switchable models**: Rejected locally with HTTP `400` `invalid_request_error` (never silently force-enabled upstream).

## 6. Models Mapping

[`src/models.ts`](../src/models.ts) expects `{ optResult: 0, data: [...] }`:

- `id` / `api.id`: `modelName`
- `providerID`: `"codefree"`
- `name`: `displayName || modelName`
- `api.url`: `https://www.srdcloud.cn`
- `api.npm`: `"@ai-sdk/openai-compatible"`
- `limit`: `{ input: maxTokens || 80000, output: maxOutputTokens || 8000, context: maxTotalTokens || (input + output) }`
- `capabilities`: `temperature: true`, `reasoning` (from `buildModelReasoning()`), `toolcall: true`, `attachment` & `input.image` = `(modelType === "multimodal")`, `interleaved: { field: "reasoning_content" }`
- `variants`: `{ [level]: { reasoningEffort: level } }` (keys published to Magpie as `reasoning_levels` when `capabilities.reasoning === true`)
- `cost`: all zeros (`0`)
- `status`: `"active"`

### Model `thinking` → Magpie `capabilities.reasoning` & `variants` Mapping

```mermaid
flowchart TD
    A["Upstream model entry.thinking"] --> B{"thinking object present?"}
    B -- No --> C["capabilities.reasoning = false, variants = {} (LEGACY)"]
    B -- Yes --> D["Parse switchable, dedupe & sort efforts on EFFORT_SCALE"]
    D --> E{"efforts.length > 0?"}
    E -- Yes --> F{"switchable === true?"}
    F -- Yes --> G["reasoning = true, variants = { none, ...efforts }"]
    F -- No --> H["reasoning = true, variants = { ...efforts } (no 'none')"]
    E -- No --> I{"switchable === true?"}
    I -- Yes --> J["reasoning = true, variants = { none, high } (toggle-only)"]
    I -- No --> K["capabilities.reasoning = false, variants = {}"]
```

## 7. 401 Retry Policy

- On HTTP `401`, drain the small error response body, invoke locked single-flight refresh (`failedAccessToken` checked to avoid double-rotating), rebuild headers with a fresh HMAC timestamp/nonce, and retry **at most once**.
- If refresh fails with HTTP `400` or `401`, return HTTP `401` with `X-Magpie-Sign-In: expired` (or rethrow `CodeFreeAuthError` with `signIn: "expired"` from `provider.models` / `auth.refresh`) so Magpie marks the account expired.
- If the retried upstream call still returns `401`, return it directly (no loop).
