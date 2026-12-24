# Magpie & OpenCode Integration Guide

## 1. Direct GitHub Install (Zero Build Step)

Magpie installs GitHub plugins using `bun add github:<owner>/<repo>` with install/build scripts disabled. Therefore:

- **Zero runtime dependencies**: `package.json` intentionally omits `"dependencies"`.
- **No `dist/` build output**: `src/*.ts` uses pure erasable TypeScript (`erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`), which executes directly in both **Bun** and **Node.js 24+**.
- Forbidden syntax: `enum`, `namespace`, parameter properties (`constructor(private x)`), non-type imports of type-only symbols.

## 2. Dual Entrypoints

| Entrypoint | `package.json` Field | Consumer | Rule |
| --- | --- | --- | --- |
| [`opencode.mjs`](../opencode.mjs) | `"main"` | Magpie & OpenCode 1.x | Must export **only** plugin functions (`CodeFreeAuthPlugin`). Any non-function export breaks OpenCode 1.x. |
| [`opencode2.mjs`](../opencode2.mjs) | `"exports": { ".": "./opencode2.mjs" }` | OpenCode 2.x | Verbatim copy of the canonical `magpie-community/plugins` `scripts/opencode2.mjs` adapter (default `{ id, setup }`). Excluded from Biome formatting. |

## 3. UI Configuration (`magpie.options` & Provider Panel)

Magpie's `auth.options` API is boolean-only. String configuration is exposed via `package.json` `magpie.options` and a sandboxed provider panel:

```json
"magpie": {
  "name": "CodeFree",
  "options": {
    "clientVersion": "1.13.0",
    "userAgent": "CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14"
  },
  "panels": [
    {
      "slot": "provider",
      "file": "ui/settings.html",
      "title": "CodeFree Client Settings",
      "titles": {
        "zh": "CodeFree 客户端设置",
        "zh-TW": "CodeFree 客戶端設定"
      }
    }
  ]
}
```

- **Do NOT add `"magpie-page"` to `keywords`**: that keyword causes Magpie to classify the package as a page-only plugin instead of a provider plugin.
- **CSP sandbox rules** for [`ui/settings.html`](../ui/settings.html) and [`ui/settings.js`](../ui/settings.js):
  - Load `<script src="_magpie/bridge.js"></script>` and classic external `<script src="settings.js" defer></script>` (no `type="module"`, so `magpie web` can inline and hash it).
  - No inline `<script>` bodies, no inline `on*=` attributes, no `<form>` elements (`form-action 'none'`), no external network URLs or `fetch()` / `WebSocket` (`connect-src 'none'`).
  - Use `--magpie-*` CSS variables and avoid fixed heights on `html` or `body`.
  - Respect Magpie's 1-request-per-second limit on `magpie.options.set()`.
  - Saving options triggers `plugin.SetPageOptions` → writes `plugins.json` → restarts the plugin host so `CodeFreeAuthPlugin(input, options)` immediately receives the updated values.

## 4. Session ID Propagation & Spoof Protection

- Magpie calls `hooks["chat.headers"](input, output)` before `auth.loader`'s `fetch`.
- For provider `"codefree"`, our hook unconditionally writes `x-codefree-internal-session` (even as `""` when `sessionID` is empty).
- `createCodeFreeFetch()` reads `x-codefree-internal-session` (falling back to `x-magpie-session` only when the internal marker was absent, e.g., direct test calls) and maps non-empty values to the upstream `sessionId` header.

## 5. Account Identity & Deduplication

`toAuthRecord()` returns:
- `userId`, `uid`, `accountId` (all equal to the normalized user ID)
- `name`: `"CodeFree (<userId>)"`

This enables both Magpie (`accountId`/`uid`) and OpenCode 2.x (`name`) to identify and deduplicate multiple signed-in accounts.

## 6. CI Verification

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs two independent jobs:
1. **`node-pnpm`**: Node 24 + `pnpm install --frozen-lockfile`, `lint`, `typecheck`, `test`, `check:plugin`.
2. **`bun-runtime`**: Fresh checkout with **no `node_modules`**, `bun test tests`, `bun scripts/check-plugin.ts`.
