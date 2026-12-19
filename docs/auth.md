# CodeFree OAuth2.0 + PKCE Authentication

This plugin uses a **manual, Docker-safe OAuth2.0 + PKCE flow** implemented in [`src/pkce.ts`](../src/pkce.ts) and [`src/oauth.ts`](../src/oauth.ts).

## 1. Why No Browser / No Local Callback Server

Magpie runs in desktop GUI, CLI, Web, and headless Docker gateway modes. To work identically everywhere:

- `authorize()` returns `method: "code"` and **`opened: true`**, which prevents Magpie CLI, desktop GUI, and Web UI from attempting to auto-launch a browser.
- No HTTP listener is bound on `127.0.0.1` (only a random port number in `10000..60000` is generated).
- The user opens the authorization URL in any browser, signs in, and pastes either the bare `code` value or the entire `http://127.0.0.1:...` redirect URL into Magpie.

## 2. PKCE & `state` Format (Critical)

- **Code verifier**: 64 random bytes, each mapped via `byte % 66` onto `ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~`.
- **Code challenge**: unpadded `base64url(SHA-256(verifier))`, `code_challenge_method=S256`.
- **`state` format**: **must** be standard Base64 (NOT base64url) of:

  ```text
  http://127.0.0.1:<port>/oauth2callback?from=codefree-o&randomCode=<4digits>
  ```

  SRDCloud decodes and validates this URL format server-side. Plain random strings are rejected with `"跳转链接不合法"`.

## 3. Code Input Parsing

`parseCodeInput()` accepts:
- Bare authorization code (`abc123...`)
- Full redirect URL (`http://127.0.0.1:43210/oauth2callback?...&code=...`)
- Query string (`?code=...&state=...` or `code=...&state=...`)

It rejects empty input, whitespace inside the code, missing `code`, and surfaces OAuth `error` / `error_description` parameters.

## 4. Token Exchange (`POST /api/usercenterbackend/oauth/access_token`)

Sent as `application/x-www-form-urlencoded` with `redirect: "manual"` and a 30s timeout:

- `grant_type=authorization_code`
- `client_id=2542334461226y3rzqmr`
- `code=<code from user>`
- `redirect_uri=https://www.srdcloud.cn/login/oauth-srdcloud-redirect`
- `code_verifier=<verifier>`

### Response Parsing Paths

1. **Hf path** (`typeof raw.access_token === "string" && raw.token_type !== "cf_token"`):
   - Call `GET /api/usercenterbackend/user` with `Authorization: Bearer <access_token>`.
   - Parse `/user` JSON with the Qn parser below.
   - Preserve `userId` from the token response if it was already present.
2. **Qn path** (`typeof raw.x_cf_token === "string"`, `typeof raw.cf_token === "string"`, or `raw.token_type === "cf_token"`):
   - Access token priority (skipping empty/whitespace values): `x_cf_token` > `cf_token` > `access_token` (only when `token_type === "cf_token"`).
   - Refresh token priority (skipping empty/whitespace values): `x_cf_refresh_token` > `refresh_token` > `refresh_cf_token` > `cf_token_refresh_token` (required).
   - `expiresIn` priority: `x_cf_token_expires_in` > `cf_token_expires_in` > `expires_in` > default `7200` (seconds).
   - `refreshCfTokenExpiresIn` priority: `x_cf_refresh_token_expires_in` > `refresh_token_expires_in` > `refresh_cf_token_expires_in` > `cf_token_refresh_token_expires_in` > default `604800` (seconds).
   - `userId` priority: `id` > `userId` > `user_id` > `uid` (positive integer or trimmed string not equal to `"0"`).
   - If `userId` is missing, call `GET /api/usercenterbackend/user` with `Authorization: Bearer <cfToken>` and merge missing fields.

## 5. Token Refresh & Expiry Semantics

- Form body sent to `POST /api/usercenterbackend/oauth/access_token`:
  - `grant_type=refresh_x_cf_token` (non-standard grant type)
  - `client_id=2542334461226y3rzqmr`
  - `x_cf_refresh_token=<refresh>`
  - `client_secret=<PROD_CLIENT_SECRET>`
- `auth.refreshLead` is `60_000` ms (1 minute) and `auth.rotating` is `true`.
- HTTP `400` or `401` during refresh throws `CodeFreeAuthError` with `signIn: "expired"`.
- Other HTTP errors (e.g. `5xx`) throw transient `CodeFreeAuthError` without `signIn: "expired"`.

## 6. Concurrency & Locking

`createAuthRefresher()` prevents rotating-token races across concurrent requests and multiple Magpie host processes:

1. Prefers Magpie's cross-process `client.auth.lock({ path: { id: "codefree" } }, fn)`.
2. Tracks a `ran` boolean so stubbed `auth.lock` implementations (older Magpie / OpenCode 1.x / 2.x) transparently fall back to an in-process single-flight `Map`.
3. Inside the lock, compares `current.access` against `failedAccessToken` — if another caller already rotated the token, it returns the newer token without calling upstream again.
4. Persists refreshed credentials via `client.auth.set({ path: { id: "codefree" }, body: updated })`.
