import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_INPUT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  PROD_BASE_URL,
  PROVIDER_ID,
} from "../src/constants.ts";
import { fetchCodeFreeModels, mapUpstreamModels } from "../src/models.ts";
import { createAuthRefresher } from "../src/oauth.ts";
import { resolvePluginOptions } from "../src/options.ts";
import { CodeFreeAuthPlugin } from "../src/plugin.ts";
import type { CodeFreeOAuthAuth, FetchLike } from "../src/types.ts";
import { CodeFreeAuthError } from "../src/types.ts";

describe("models discovery and mapping", () => {
  it("maps text and multimodal models with defaults and interleaved reasoning field", () => {
    const models = mapUpstreamModels({
      optResult: 0,
      data: [
        {
          modelName: "deepseek-r1",
          displayName: "DeepSeek R1",
          maxTokens: 64000,
          maxOutputTokens: 16000,
          maxTotalTokens: 80000,
          modelType: "text",
        },
        {
          modelName: "qwen-vl",
          modelType: "multimodal",
        },
      ],
    });

    assert.deepEqual(Object.keys(models), ["deepseek-r1", "qwen-vl"]);
    const r1 = models["deepseek-r1"];
    assert.ok(r1);
    assert.equal(r1.providerID, PROVIDER_ID);
    assert.equal(r1.name, "DeepSeek R1");
    assert.equal(r1.api.url, PROD_BASE_URL);
    assert.equal(r1.api.npm, "@ai-sdk/openai-compatible");
    assert.deepEqual(r1.limit, { context: 80000, input: 64000, output: 16000 });
    assert.equal(r1.capabilities.input.image, false);
    assert.equal(r1.capabilities.attachment, false);
    assert.equal(r1.capabilities.reasoning, false);
    assert.deepEqual(r1.variants, {});
    assert.deepEqual(r1.capabilities.interleaved, { field: "reasoning_content" });

    const vl = models["qwen-vl"];
    assert.ok(vl);
    assert.equal(vl.name, "qwen-vl");
    assert.equal(vl.capabilities.input.image, true);
    assert.equal(vl.capabilities.attachment, true);
    assert.equal(vl.capabilities.reasoning, false);
    assert.deepEqual(vl.variants, {});
    assert.deepEqual(vl.limit, {
      context: DEFAULT_INPUT_LIMIT + DEFAULT_OUTPUT_LIMIT,
      input: DEFAULT_INPUT_LIMIT,
      output: DEFAULT_OUTPUT_LIMIT,
    });
  });

  it("maps thinking capabilities and variants for switchable, fixed, and toggle-only models", () => {
    const models = mapUpstreamModels({
      optResult: 0,
      data: [
        {
          modelName: "qwen-think",
          thinking: {
            switchable: true,
            efforts: [{ value: "low" }, { value: "medium" }, { value: "xhigh" }],
            defaultEffort: "low",
          },
        },
        {
          modelName: "glm-fixed",
          thinking: {
            switchable: false,
            efforts: [{ value: "low" }, { value: "high" }, { value: "max" }],
            defaultEffort: "low",
          },
        },
        {
          modelName: "toggle-only",
          thinking: {
            switchable: true,
            efforts: [],
          },
        },
      ],
    });

    assert.equal(models["qwen-think"]?.capabilities.reasoning, true);
    assert.deepEqual(models["qwen-think"]?.variants, {
      none: { reasoningEffort: "none" },
      low: { reasoningEffort: "low" },
      medium: { reasoningEffort: "medium" },
      xhigh: { reasoningEffort: "xhigh" },
    });

    assert.equal(models["glm-fixed"]?.capabilities.reasoning, true);
    assert.deepEqual(models["glm-fixed"]?.variants, {
      low: { reasoningEffort: "low" },
      high: { reasoningEffort: "high" },
      max: { reasoningEffort: "max" },
    });

    assert.equal(models["toggle-only"]?.capabilities.reasoning, true);
    assert.deepEqual(models["toggle-only"]?.variants, {
      none: { reasoningEffort: "none" },
      high: { reasoningEffort: "high" },
    });
  });

  it("rejects non-zero optResult responses", () => {
    assert.throws(
      () => mapUpstreamModels({ optResult: 1, msg: "forbidden", data: [] }),
      /forbidden/,
    );
  });

  it("retries models fetch once after 401 refresh and propagates expired refresh", async () => {
    let auth: CodeFreeOAuthAuth = {
      type: "oauth",
      access: "old_tok",
      refresh: "ref_1",
      expires: Date.now() + 3_600_000,
      userId: "u1",
    };
    let modelCalls = 0;

    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.endsWith("/oauth/access_token")) {
        return new Response(
          JSON.stringify({ x_cf_token: "new_tok", x_cf_refresh_token: "ref_2" }),
          { status: 200 },
        );
      }
      assert.ok(url.includes("/versions/1.9.0"));
      modelCalls += 1;
      if (modelCalls === 1) {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response(JSON.stringify({ optResult: 0, data: [{ modelName: "m-retried" }] }), {
        status: 200,
      });
    };

    const refresher = createAuthRefresher({
      getAuth: async () => auth,
      fetchImpl: mockFetch,
    });
    const got = await fetchCodeFreeModels({
      options: resolvePluginOptions({ clientVersion: "1.9.0" }),
      refresher,
      fetchImpl: mockFetch,
    });
    assert.equal(modelCalls, 2);
    assert.ok(got["m-retried"]);

    // Expired refresh must surface CodeFreeAuthError(signIn: "expired").
    const expiredFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.endsWith("/oauth/access_token")) {
        return new Response("expired", { status: 400 });
      }
      return new Response("unauthorized", { status: 401 });
    };
    auth = { ...auth, access: "stale" };
    const expiredRefresher = createAuthRefresher({
      getAuth: async () => auth,
      fetchImpl: expiredFetch,
    });
    await assert.rejects(
      () =>
        fetchCodeFreeModels({
          options: resolvePluginOptions(),
          refresher: expiredRefresher,
          fetchImpl: expiredFetch,
        }),
      (err: unknown) => err instanceof CodeFreeAuthError && err.signIn === "expired",
    );
  });

  it("falls back to previous provider.models reference on transient 500 error", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("server error", { status: 500 });
    try {
      const hooks = await CodeFreeAuthPlugin({}, {});
      const previous = { existing: { id: "existing" } };
      const result = await hooks.provider.models(
        { id: PROVIDER_ID, models: previous },
        {
          auth: {
            type: "oauth",
            access: "tok",
            refresh: "ref",
            expires: Date.now() + 3_600_000,
            userId: "u1",
          },
        },
      );
      assert.equal(result, previous);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
