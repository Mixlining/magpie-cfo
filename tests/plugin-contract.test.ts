import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_CLIENT_VERSION,
  DEFAULT_USER_AGENT,
  INTERNAL_SESSION_HEADER,
  PROD_BASE_URL,
  PROVIDER_ID,
  REFRESH_LEAD_MS,
} from "../src/constants.ts";
import { resolvePluginOptions } from "../src/options.ts";

describe("plugin contract (v1 opencode.mjs & v2 opencode2.mjs)", () => {
  it("validates option sanitization and fallback", () => {
    assert.deepEqual(resolvePluginOptions(undefined), {
      clientVersion: DEFAULT_CLIENT_VERSION,
      userAgent: DEFAULT_USER_AGENT,
    });
    assert.equal(DEFAULT_CLIENT_VERSION, "1.13.0");
    assert.deepEqual(resolvePluginOptions({ clientVersion: "../bad", userAgent: "ok\r\nevil" }), {
      clientVersion: "1.13.0",
      userAgent: DEFAULT_USER_AGENT,
    });
    assert.deepEqual(resolvePluginOptions({ userAgent: "" }), {
      clientVersion: "1.13.0",
      userAgent: "",
    });
    assert.deepEqual(resolvePluginOptions({ clientVersion: " 1.9.1 ", userAgent: " UA/1 " }), {
      clientVersion: "1.9.1",
      userAgent: "UA/1",
    });
  });

  it("exports ONLY plugin functions from opencode.mjs and fulfills Magpie hooks", async () => {
    const mod = (await import(new URL("../opencode.mjs", import.meta.url).href)) as {
      CodeFreeAuthPlugin: typeof import("../src/plugin.ts").CodeFreeAuthPlugin;
    };
    const entries = Object.entries(mod);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.[0], "CodeFreeAuthPlugin");
    assert.equal(typeof entries[0]?.[1], "function");
    assert.equal(mod.CodeFreeAuthPlugin.length, 2);

    const hooks = await mod.CodeFreeAuthPlugin({}, { clientVersion: "1.8.0", userAgent: "" });
    const cfg: {
      provider: Record<
        string,
        { id?: string; npm?: string; api?: string; options?: Record<string, unknown> }
      >;
    } = {
      provider: {},
    };
    await hooks.config(cfg);
    const providerCfg = cfg.provider[PROVIDER_ID];
    assert.ok(providerCfg);
    assert.equal(providerCfg.id, PROVIDER_ID);
    assert.equal(providerCfg.npm, "@ai-sdk/openai-compatible");
    assert.equal(providerCfg.api, PROD_BASE_URL);
    assert.equal(providerCfg.options?.baseURL, PROD_BASE_URL);

    // chat.headers sets internal session header strictly for codefree provider
    const out1 = { headers: {} as Record<string, string> };
    await hooks["chat.headers"](
      { sessionID: "sess-123", provider: { info: { id: PROVIDER_ID } } },
      out1,
    );
    assert.equal(out1.headers[INTERNAL_SESSION_HEADER], "sess-123");

    const outOther = { headers: {} as Record<string, string> };
    await hooks["chat.headers"](
      { sessionID: "sess-123", provider: { info: { id: "other" } } },
      outOther,
    );
    assert.equal(INTERNAL_SESSION_HEADER in outOther.headers, false);

    // auth hook shape
    assert.equal(hooks.auth.provider, PROVIDER_ID);
    assert.equal(hooks.auth.refreshLead, REFRESH_LEAD_MS);
    assert.equal(hooks.auth.rotating, true);
    assert.equal(typeof hooks.auth.refresh, "function");
    assert.equal(typeof hooks.auth.loader, "function");
    assert.equal(hooks.auth.methods.length, 1);

    const method = hooks.auth.methods[0];
    assert.ok(method);
    const authResult = await method.authorize();
    assert.equal(authResult.method, "code");
    assert.equal(authResult.opened, true);
    assert.equal(typeof authResult.callback, "function");
    const parsedUrl = new URL(authResult.url);
    assert.equal(parsedUrl.origin, PROD_BASE_URL);
    const decodedState = Buffer.from(parsedUrl.searchParams.get("state") ?? "", "base64").toString(
      "utf8",
    );
    assert.match(
      decodedState,
      /^http:\/\/127\.0\.0\.1:\d+\/oauth2callback\?from=codefree-o&randomCode=\d{4}$/,
    );

    // Bug 6: auth.refresh reuses shared refreshAuthRecord and falls back to /user for missing userId
    const origFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.endsWith("/oauth/access_token")) {
        return new Response(
          JSON.stringify({ x_cf_token: "ref_tok", x_cf_refresh_token: "ref_rt" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ id: "u_from_info", x_cf_token: "ref_tok", x_cf_refresh_token: "ref_rt" }),
        { status: 200 },
      );
    };
    try {
      const refreshed = await hooks.auth.refresh({
        type: "oauth",
        access: "old",
        refresh: "old_rt",
        expires: 0,
        userId: "",
      });
      assert.equal(refreshed.userId, "u_from_info");
      assert.equal(refreshed.access, "ref_tok");
      assert.equal(seenUrls.length, 2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("exposes reasoning variants cleanly through opencode2.mjs modelOf adapter", async () => {
    const mod2 = (await import(new URL("../opencode2.mjs", import.meta.url).href)) as {
      modelOf: (
        providerID: string,
        provider: { baseURL: string; npm: string },
        key: string,
        m: unknown,
      ) => { variants: Array<{ id: string; settings?: Record<string, unknown> }> };
    };
    const { mapUpstreamModels } = await import("../src/models.ts");
    const mapped = mapUpstreamModels({
      optResult: 0,
      data: [
        {
          modelName: "Qwen3.8-27B-TokenPlan",
          thinking: {
            switchable: true,
            efforts: [{ value: "low" }, { value: "medium" }, { value: "xhigh" }],
            defaultEffort: "low",
          },
        },
      ],
    });
    const m2 = mod2.modelOf(
      PROVIDER_ID,
      { baseURL: PROD_BASE_URL, npm: "@ai-sdk/openai-compatible" },
      "Qwen3.8-27B-TokenPlan",
      mapped["Qwen3.8-27B-TokenPlan"],
    );
    assert.deepEqual(m2.variants, [
      { id: "none", settings: { reasoningEffort: "none" } },
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "medium", settings: { reasoningEffort: "medium" } },
      { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
    ]);
  });

  it("loads cleanly through opencode2.mjs default { id, setup }", async () => {
    const mod2 = (await import(new URL("../opencode2.mjs", import.meta.url).href)) as {
      default: { id: string; setup: (ctx: unknown) => Promise<() => void> };
    };
    assert.equal(typeof mod2.default, "object");
    assert.equal(mod2.default.id, "magpie-cfo");
    assert.equal(typeof mod2.default.setup, "function");

    const integrations: unknown[] = [];
    const providers: unknown[] = [];
    const sdkHooks: Array<{ hook: string; opts: unknown }> = [];

    const mockCtx = {
      location: { directory: process.cwd() },
      storage: {
        get: async () => undefined,
        set: async () => undefined,
      },
      integration: {
        connection: {
          active: async () => undefined,
          resolve: async () => undefined,
        },
        transform: async (fn: (editor: unknown) => void) => {
          fn({
            update: () => undefined,
            method: {
              update: (entry: unknown) => integrations.push(entry),
            },
          });
        },
      },
      provider: {
        transform: async (fn: (editor: unknown) => void) => {
          fn({
            add: (entry: unknown) => providers.push(entry),
          });
        },
        reload: async () => undefined,
      },
      aisdk: {
        hook: async (hook: string, _fn: unknown, opts: unknown) => {
          sdkHooks.push({ hook, opts });
        },
      },
    };

    const cleanup = await mod2.default.setup(mockCtx);
    assert.equal(typeof cleanup, "function");
    assert.equal(integrations.length, 1);
    assert.equal(providers.length, 1);
    assert.equal(sdkHooks.length, 1);
    assert.equal(sdkHooks[0]?.hook, "sdk");
    cleanup();
  });
});
