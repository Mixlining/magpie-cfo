# AGENTS.md

`magpie-cfo` is a **Magpie / OpenCode provider plugin** (provider ID: `codefree`) that simulates `codefree-o` (SRDCloud CodeFree) client requests.

- Official Magpie plugin guide: https://usemagpie.ai/docs/plugins

## Documentation Index

- [docs/protocol.md](docs/protocol.md) — Production endpoints, hardcoded constants, HMAC-SHA256 signing, strict outbound header whitelist, body passthrough, SSE streaming, models mapping, and 401 retry rules.
- [docs/auth.md](docs/auth.md) — Manual Docker-safe OAuth2.0 + PKCE flow, `state` Base64 URL requirement, Hf/Qn token parsing ladders, `refresh_x_cf_token`, `signIn: "expired"`, and single-flight locking.
- [docs/magpie-integration.md](docs/magpie-integration.md) — Dual entrypoints (`opencode.mjs` / `opencode2.mjs`), zero-build GitHub install, `magpie.options`, CSP-compliant settings panel, session ID propagation, and CI.

## Repository Map

- `opencode.mjs` — Magpie & OpenCode 1.x entrypoint (exports **only** `CodeFreeAuthPlugin`).
- `opencode2.mjs` — OpenCode 2.x adapter (verbatim copy of canonical community `opencode2.mjs`; excluded from Biome).
- `src/` — Pure erasable TypeScript modules (zero runtime dependencies):
  - `constants.ts` — Hardcoded CodeFree prod constants & defaults.
  - `types.ts` — Shared types and `CodeFreeAuthError`.
  - `options.ts` — Sanitization for `clientVersion` (default `"1.13.0"`) and `userAgent` (default `"CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14"`; explicit `""` omits `User-Agent`).
  - `pkce.ts` — PKCE verifier/challenge, Base64 callback `state`, authorize URL builder, code/URL input parser.
  - `signer.ts` — Pre-decoded HMAC-SHA256 request signer.
  - `oauth.ts` — Token exchange (Hf/Qn), `/user` lookup, `refresh_x_cf_token`, `toAuthRecord`, locked single-flight refresher.
  - `thinking.ts` — Upstream `thinking` parser, Magpie `variants` builder, nearest-effort auto-correction (`chat_template_kwargs`), and per-account shared `ModelThinkingCache` with cold-start single-flight lazy refresh.
  - `body.ts` — Single-pass top-level JSON scanner extracting `model`, `stream`, and `hasThinkingFields` without allocating nested objects.
  - `headers.ts` — Strict whitelist outbound header builders starting from fresh `new Headers()`.
  - `fetch.ts` — Origin-locked URL rewriter, zero-leak forwarding, conditional thinking normalization (with local HTTP 400 reject for disabling non-switchable models), 401 single-retry, zero-parse SSE passthrough.
  - `models.ts` — Model discovery, `thinking` metadata extraction, and OpenCode/Magpie model schema mapping (`capabilities.reasoning` + `variants`).
  - `plugin.ts` — `CodeFreeAuthPlugin` assembling `config`, `chat.headers`, `provider.models`, shared `ModelThinkingCache`, and `auth`.
- `ui/settings.html`, `ui/settings.js` — CSP-compliant Magpie Provider settings panel.
- `tests/` — Offline unit & contract tests (using only `node:test`, `node:assert/strict`, and DI so both Node 24 and Bun execute them).
- `scripts/check-plugin.ts` — Standalone manifest, CSP, and v1/v2 entrypoint contract checker.
- `scripts/live-smoke.ts` — Live smoke verification against `https://www.srdcloud.cn` (memory-only by default; supports optional external `--auth-file`).

## Non-Negotiable Constraints

1. **Zero client header leakage**: Always construct outbound headers from a fresh `new Headers()` in `src/headers.ts`. Never copy inbound headers (`Authorization`, `x-api-key`, client `User-Agent`, `x-stainless-*`, `anthropic-*`, `x-magpie-*`, `Cookie`, etc.).
2. **Never auto-open a browser or bind a local port**: `authorize()` must keep `method: "code"` and `opened: true` for Docker gateway compatibility. `state` must remain standard Base64 of `http://127.0.0.1:<port>/oauth2callback?from=codefree-o&randomCode=<4digits>`.
3. **Hardcoded protocol constants**: Only `clientVersion` and `userAgent` are UI-configurable via `magpie.options`. Do not add env vars, `dev`/`test` modes, uTLS customization, or `auth.usage` / SSE quota parsing.
4. **Minimal-touch body normalization & untouched SSE streaming**: Keep zero-parse passthrough for known LEGACY models without thinking/effort fields and on degraded cache misses. Only rewrite JSON minimally when translating/auto-correcting/stripping thinking parameters into CodeFree's `chat_template_kwargs` format (preserving unrelated custom keys). Return SSE responses directly without buffering.
5. **Direct GitHub install compatibility**: Zero runtime `dependencies` in `package.json`. Use pure erasable TypeScript (`import type`, explicit `.ts` extensions, no `enum`/`namespace`/parameter properties).
6. **Entrypoint integrity**: Keep `opencode.mjs` exporting only plugin functions. Keep `opencode2.mjs` verbatim. Never add `"magpie-page"` to `package.json` `keywords`.
7. **Panel CSP compliance**: No inline `<script>`, no `type="module"`, no inline `on*=` handlers, no `<form>`, no network calls in `ui/settings.*`.
8. **No real credentials in the repo**: Never commit tokens, cookies, or ephemeral PKCE files.

## Commands

```bash
pnpm install              # Install devDependencies (typescript, @types/node, @biomejs/biome)
pnpm run lint             # Biome check
pnpm run typecheck        # tsc --noEmit
pnpm test                 # Run all 8 test suites via Node 24 native test runner
pnpm run check:plugin     # Verify package.json, UI CSP, opencode.mjs, opencode2.mjs
pnpm run check            # Run all offline checks above
pnpm run smoke:live       # Interactive live smoke test against www.srdcloud.cn
```
