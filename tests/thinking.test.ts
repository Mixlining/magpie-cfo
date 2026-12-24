import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAGPIE_SIGN_IN_HEADER, PROD_BASE_URL } from "../src/constants.ts";
import { createCodeFreeFetch } from "../src/fetch.ts";
import { mapUpstreamModelsWithMeta } from "../src/models.ts";
import { createAuthRefresher } from "../src/oauth.ts";
import { resolvePluginOptions } from "../src/options.ts";
import {
  buildModelReasoning,
  createModelThinkingCache,
  fitThinkingEffort,
  makeThinkingCacheKey,
  normalizeChatThinkingBody,
  parseUpstreamThinking,
} from "../src/thinking.ts";
import type { CodeFreeOAuthAuth, FetchLike } from "../src/types.ts";
import { CodeFreeAuthError } from "../src/types.ts";

const REAL_MODEL_FIXTURE = {
  optResult: 0,
  data: [
    {
      modelName: "GLM-5.1-ctyun-oc",
      displayName: "GLM-5.1-ctyun-oc-Unlimited",
      maxTokens: 112000,
      modelType: "chat",
      maxOutputTokens: 16000,
      maxTotalTokens: 128000,
      accessMode: "LEGACY",
    },
    {
      modelName: "MiniMax-M2.5-ctyun-oc",
      displayName: "MiniMax-M2.5-ctyun-oc-Unlimited",
      maxTokens: 112000,
      modelType: "chat",
      maxOutputTokens: 16000,
      maxTotalTokens: 128000,
      accessMode: "LEGACY",
    },
    {
      modelName: "Qwen3.8-27B-TokenPlan",
      displayName: "Qwen3.8-27B（多模态）",
      thinking: {
        switchable: true,
        efforts: [
          { value: "low", label: "低" },
          { value: "medium", label: "中" },
          { value: "xhigh", label: "高" },
        ],
        defaultEffort: "low",
      },
      maxTokens: 184000,
      modelType: "multimodal",
      maxOutputTokens: 16000,
      maxTotalTokens: 200000,
      accessMode: "UNIFIED",
    },
    {
      modelName: "GLM-5.3-TokenPlan",
      displayName: "GLM-5.3",
      thinking: {
        switchable: false,
        efforts: [
          { value: "low", label: "轻度" },
          { value: "high", label: "中度" },
          { value: "max", label: "高" },
        ],
        defaultEffort: "low",
      },
      maxTokens: 240000,
      modelType: "chat",
      maxOutputTokens: 16000,
      maxTotalTokens: 256000,
      accessMode: "UNIFIED",
    },
    {
      modelName: "TeleXing4.0-29B-A4B",
      displayName: "TeleXing4.0-29B-A4B-Unlimited",
      maxTokens: 232000,
      modelType: "chat",
      maxOutputTokens: 24000,
      maxTotalTokens: 256000,
      accessMode: "LEGACY",
    },
    {
      modelName: "DeepSeek-V4.1-Flash-1214-TokenPlan",
      displayName: "DeepSeek-V4.1-Flash-1214",
      thinking: {
        switchable: true,
        efforts: [
          { value: "low", label: "轻度" },
          { value: "high", label: "中度" },
          { value: "xhigh", label: "高" },
          { value: "max", label: "极高" },
        ],
        defaultEffort: "low",
      },
      maxTokens: 240000,
      modelType: "multimodal",
      maxOutputTokens: 16000,
      maxTotalTokens: 256000,
      accessMode: "UNIFIED",
    },
    {
      modelName: "Xing4.1-Preview",
      displayName: "Xing4.1-Preview-Unlimited",
      maxTokens: 917504,
      modelType: "chat",
      maxOutputTokens: 131072,
      maxTotalTokens: 1048576,
      accessMode: "LEGACY",
    },
  ],
};

function makeAuth(overrides?: Partial<CodeFreeOAuthAuth>): CodeFreeOAuthAuth {
  return {
    type: "oauth",
    access: "cf_tok_1",
    refresh: "cf_ref_1",
    expires: Date.now() + 3_600_000,
    userId: "user_1",
    ...overrides,
  };
}

describe("thinking parsing and Magpie variant mapping", () => {
  it("maps all 7 models from the real model.json fixture accurately", () => {
    const { models, thinkingByModel } = mapUpstreamModelsWithMeta(REAL_MODEL_FIXTURE);

    for (const legacyId of [
      "GLM-5.1-ctyun-oc",
      "MiniMax-M2.5-ctyun-oc",
      "TeleXing4.0-29B-A4B",
      "Xing4.1-Preview",
    ]) {
      assert.equal(models[legacyId]?.capabilities.reasoning, false, legacyId);
      assert.deepEqual(models[legacyId]?.variants, {}, legacyId);
      assert.deepEqual(models[legacyId]?.capabilities.interleaved, { field: "reasoning_content" });
      assert.equal(thinkingByModel.has(legacyId), true);
      assert.equal(thinkingByModel.get(legacyId), undefined);
    }

    assert.equal(models["Qwen3.8-27B-TokenPlan"]?.capabilities.reasoning, true);
    assert.deepEqual(Object.keys(models["Qwen3.8-27B-TokenPlan"]?.variants ?? {}), [
      "none",
      "low",
      "medium",
      "xhigh",
    ]);

    assert.equal(models["GLM-5.3-TokenPlan"]?.capabilities.reasoning, true);
    assert.deepEqual(Object.keys(models["GLM-5.3-TokenPlan"]?.variants ?? {}), [
      "low",
      "high",
      "max",
    ]);

    assert.equal(models["DeepSeek-V4.1-Flash-1214-TokenPlan"]?.capabilities.reasoning, true);
    assert.deepEqual(Object.keys(models["DeepSeek-V4.1-Flash-1214-TokenPlan"]?.variants ?? {}), [
      "none",
      "low",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("handles toggle-only switchable models, empty non-switchable, sorting, and deduplication", () => {
    const toggleOnly = parseUpstreamThinking({ switchable: true, efforts: [] });
    assert.deepEqual(buildModelReasoning(toggleOnly), {
      reasoning: true,
      variants: {
        none: { reasoningEffort: "none" },
        high: { reasoningEffort: "high" },
      },
    });

    const emptyFixed = parseUpstreamThinking({ switchable: false, efforts: [] });
    assert.deepEqual(buildModelReasoning(emptyFixed), { reasoning: false, variants: {} });

    const messy = parseUpstreamThinking({
      switchable: true,
      efforts: [
        { value: "MAX" },
        { value: "none" },
        { value: "low" },
        { value: "Low" },
        { value: "extra_high" },
        { value: "custom-tier" },
        { value: " " },
      ],
      defaultEffort: null,
    });
    assert.deepEqual(messy, {
      switchable: true,
      efforts: ["low", "xhigh", "max", "custom-tier"],
      defaultEffort: null,
    });
  });
});

describe("effort fitting (nearest level, round up on ties)", () => {
  it("fits exact matches, aliases, ties, extremes, and unrecognized words", () => {
    const qwen = ["low", "medium", "xhigh"];
    assert.equal(fitThinkingEffort("medium", qwen), "medium");
    assert.equal(fitThinkingEffort("EXTRA_HIGH", qwen), "xhigh");
    assert.equal(fitThinkingEffort("extra-high", qwen), "xhigh");
    assert.equal(fitThinkingEffort("med", qwen), "medium");
    assert.equal(fitThinkingEffort("minimal", qwen), "low");
    assert.equal(fitThinkingEffort("high", qwen), "xhigh"); // tie between medium(2) & xhigh(4) -> round up
    assert.equal(fitThinkingEffort("max", qwen), "xhigh");
    assert.equal(fitThinkingEffort("ultra", qwen), "xhigh");
    assert.equal(fitThinkingEffort("turbo", qwen), "xhigh"); // unrecognized -> highest
    assert.equal(fitThinkingEffort("", qwen), "xhigh");

    const glm53 = ["low", "high", "max"];
    assert.equal(fitThinkingEffort("medium", glm53), "high"); // tie between low(1) & high(3) -> round up
    assert.equal(fitThinkingEffort("xhigh", glm53), "max"); // tie between high(3) & max(5) -> round up
    assert.equal(fitThinkingEffort("maximum", glm53), "max");
    assert.equal(fitThinkingEffort("ultra", glm53), "max");

    const ds41 = ["low", "high", "xhigh", "max"];
    assert.equal(fitThinkingEffort("medium", ds41), "high");
    assert.equal(fitThinkingEffort("minimal", ds41), "low");
    assert.equal(fitThinkingEffort("bogus", ds41), "max");
  });
});

describe("normalizeChatThinkingBody", () => {
  const qwenThinking = {
    switchable: true,
    efforts: ["low", "medium", "xhigh"],
    defaultEffort: "low",
  };
  const glm53Thinking = {
    switchable: false,
    efforts: ["low", "high", "max"],
    defaultEffort: "low",
  };
  const toggleOnlyThinking = { switchable: true, efforts: [], defaultEffort: undefined };
  const defaultOffThinking = { switchable: true, efforts: ["low", "high"], defaultEffort: null };

  it("translates supported efforts and strips top-level thinking keys while preserving custom ctk keys", () => {
    const res = normalizeChatThinkingBody({
      body: JSON.stringify({
        model: "Qwen3.8-27B-TokenPlan",
        reasoning_effort: "medium",
        enable_thinking: true,
        thinking: { type: "enabled" },
        reasoning: { effort: "low", enabled: true },
        chat_template_kwargs: { custom: true },
      }),
      hasThinkingFields: true,
      model: "Qwen3.8-27B-TokenPlan",
      known: true,
      thinking: qwenThinking,
    });
    assert.equal(res.action, "rewrite");
    assert.deepEqual(JSON.parse(res.body), {
      model: "Qwen3.8-27B-TokenPlan",
      chat_template_kwargs: {
        custom: true,
        enable_thinking: true,
        reasoning_effort: "medium",
      },
    });
  });

  it("auto-corrects unsupported and invalid efforts via nearest round-up or highest fallback", () => {
    const tieRes = normalizeChatThinkingBody({
      body: JSON.stringify({ model: "GLM-5.3-TokenPlan", reasoning_effort: "medium" }),
      hasThinkingFields: true,
      model: "GLM-5.3-TokenPlan",
      known: true,
      thinking: glm53Thinking,
    });
    assert.equal(tieRes.action, "rewrite");
    assert.deepEqual(JSON.parse(tieRes.body).chat_template_kwargs, {
      enable_thinking: true,
      reasoning_effort: "high",
    });

    const badRes = normalizeChatThinkingBody({
      body: JSON.stringify({ model: "GLM-5.3-TokenPlan", reasoning_effort: 42 }),
      hasThinkingFields: true,
      model: "GLM-5.3-TokenPlan",
      known: true,
      thinking: glm53Thinking,
    });
    assert.equal(badRes.action, "rewrite");
    assert.deepEqual(JSON.parse(badRes.body).chat_template_kwargs, {
      enable_thinking: true,
      reasoning_effort: "max",
    });

    const ctkRes = normalizeChatThinkingBody({
      body: JSON.stringify({
        model: "Qwen3.8-27B-TokenPlan",
        chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" },
      }),
      hasThinkingFields: true,
      model: "Qwen3.8-27B-TokenPlan",
      known: true,
      thinking: qwenThinking,
    });
    assert.equal(ctkRes.action, "rewrite");
    assert.deepEqual(JSON.parse(ctkRes.body).chat_template_kwargs, {
      enable_thinking: true,
      reasoning_effort: "xhigh",
    });
  });

  it("handles defaults (highest effort vs defaultEffort=null) and toggle-only models", () => {
    const omitRes = normalizeChatThinkingBody({
      body: JSON.stringify({ model: "Qwen3.8-27B-TokenPlan", messages: [] }),
      hasThinkingFields: false,
      model: "Qwen3.8-27B-TokenPlan",
      known: true,
      thinking: qwenThinking,
    });
    assert.equal(omitRes.action, "rewrite");
    assert.deepEqual(JSON.parse(omitRes.body).chat_template_kwargs, {
      enable_thinking: true,
      reasoning_effort: "xhigh",
    });

    const offDefaultRes = normalizeChatThinkingBody({
      body: JSON.stringify({ model: "m-off", messages: [] }),
      hasThinkingFields: false,
      model: "m-off",
      known: true,
      thinking: defaultOffThinking,
    });
    assert.equal(offDefaultRes.action, "rewrite");
    assert.deepEqual(JSON.parse(offDefaultRes.body).chat_template_kwargs, {
      enable_thinking: false,
    });

    const toggleOnRes = normalizeChatThinkingBody({
      body: JSON.stringify({ model: "m-toggle", reasoning_effort: "high" }),
      hasThinkingFields: true,
      model: "m-toggle",
      known: true,
      thinking: toggleOnlyThinking,
    });
    assert.equal(toggleOnRes.action, "rewrite");
    assert.deepEqual(JSON.parse(toggleOnRes.body).chat_template_kwargs, {
      enable_thinking: true,
    });

    const toggleOffRes = normalizeChatThinkingBody({
      body: JSON.stringify({ model: "m-toggle", thinking: { type: "disabled" } }),
      hasThinkingFields: true,
      model: "m-toggle",
      known: true,
      thinking: toggleOnlyThinking,
    });
    assert.equal(toggleOffRes.action, "rewrite");
    assert.deepEqual(JSON.parse(toggleOffRes.body).chat_template_kwargs, {
      enable_thinking: false,
    });
  });

  it("returns passthrough when body already matches normalized chat_template_kwargs", () => {
    const res = normalizeChatThinkingBody({
      body: JSON.stringify({
        model: "Qwen3.8-27B-TokenPlan",
        chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh" },
      }),
      hasThinkingFields: true,
      model: "Qwen3.8-27B-TokenPlan",
      known: true,
      thinking: qwenThinking,
    });
    assert.equal(res.action, "passthrough");
  });

  it("allows disabling switchable models and rejects disabling non-switchable models", () => {
    for (const payload of [
      { model: "Qwen3.8-27B-TokenPlan", reasoning_effort: "none" },
      { model: "Qwen3.8-27B-TokenPlan", reasoning: { effort: "off" } },
      { model: "Qwen3.8-27B-TokenPlan", chat_template_kwargs: { reasoning_effort: "disabled" } },
      { model: "Qwen3.8-27B-TokenPlan", enable_thinking: false },
      { model: "Qwen3.8-27B-TokenPlan", thinking: { type: "disabled" } },
      { model: "Qwen3.8-27B-TokenPlan", reasoning: { enabled: false } },
    ]) {
      const okRes = normalizeChatThinkingBody({
        body: JSON.stringify(payload),
        hasThinkingFields: true,
        model: "Qwen3.8-27B-TokenPlan",
        known: true,
        thinking: qwenThinking,
      });
      assert.equal(okRes.action, "rewrite");
      assert.deepEqual(JSON.parse(okRes.body).chat_template_kwargs, { enable_thinking: false });

      const rejRes = normalizeChatThinkingBody({
        body: JSON.stringify({ ...payload, model: "GLM-5.3-TokenPlan" }),
        hasThinkingFields: true,
        model: "GLM-5.3-TokenPlan",
        known: true,
        thinking: glm53Thinking,
      });
      assert.equal(rejRes.action, "reject");
    }
  });

  it("fast-paths LEGACY models without thinking fields and strips only effort fields", () => {
    assert.equal(
      normalizeChatThinkingBody({
        body: '{"model":"GLM-5.1-ctyun-oc","messages":[]}',
        hasThinkingFields: false,
        model: "GLM-5.1-ctyun-oc",
        known: true,
        thinking: undefined,
      }).action,
      "passthrough",
    );

    assert.equal(
      normalizeChatThinkingBody({
        body: JSON.stringify({
          model: "GLM-5.1-ctyun-oc",
          chat_template_kwargs: { custom: true },
        }),
        hasThinkingFields: true,
        model: "GLM-5.1-ctyun-oc",
        known: true,
        thinking: undefined,
      }).action,
      "passthrough",
    );

    const stripped = normalizeChatThinkingBody({
      body: JSON.stringify({
        model: "GLM-5.1-ctyun-oc",
        reasoning_effort: "high",
        reasoning: { effort: "low" },
        chat_template_kwargs: { custom: true, reasoning_effort: "max" },
      }),
      hasThinkingFields: true,
      model: "GLM-5.1-ctyun-oc",
      known: true,
      thinking: undefined,
    });
    assert.equal(stripped.action, "rewrite");
    assert.deepEqual(JSON.parse(stripped.body), {
      model: "GLM-5.1-ctyun-oc",
      chat_template_kwargs: { custom: true },
    });

    assert.equal(
      normalizeChatThinkingBody({
        body: JSON.stringify({ model: "unknown-model", reasoning_effort: "bogus" }),
        hasThinkingFields: true,
        model: "unknown-model",
        known: false,
        thinking: undefined,
      }).action,
      "passthrough",
    );
  });
});

describe("ModelThinkingCache and fetch integration", () => {
  it("deduplicates cold-start lazy /models fetch, enforces cooldowns, and isolates accounts", async () => {
    let clock = 1_000_000;
    let modelsCalls = 0;
    const seenChatBodies: Array<Record<string, unknown>> = [];
    const cache = createModelThinkingCache({
      ttlMs: 10 * 60_000,
      failureCooldownMs: 60_000,
      unknownRecheckCooldownMs: 60_000,
      now: () => clock,
    });

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/modelmgr/")) {
        modelsCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify(REAL_MODEL_FIXTURE), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      seenChatBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response('{"id":"ok"}', { status: 200 });
    };

    const fetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth({ userId: "acct_a" }),
      options: resolvePluginOptions(),
      thinkingCache: cache,
      fetchImpl: mockFetch,
      now: () => clock,
    });

    // Two concurrent cold-start requests share a single /models call
    await Promise.all([
      fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "Qwen3.8-27B-TokenPlan", reasoning_effort: "high" }),
      }),
      fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({
          model: "DeepSeek-V4.1-Flash-1214-TokenPlan",
          reasoning_effort: "medium",
        }),
      }),
    ]);
    assert.equal(modelsCalls, 1);
    assert.equal(seenChatBodies.length, 2);
    assert.deepEqual(
      seenChatBodies
        .map((b) => b.chat_template_kwargs)
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      [
        { enable_thinking: true, reasoning_effort: "high" },
        { enable_thinking: true, reasoning_effort: "xhigh" },
      ],
    );

    // Warm hit does not call /models again
    await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3-TokenPlan", reasoning_effort: "max" }),
    });
    assert.equal(modelsCalls, 1);

    // Disabling non-switchable model returns local HTTP 400 without calling chat upstream
    const rejected = await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3-TokenPlan", reasoning_effort: "none" }),
    });
    assert.equal(rejected.status, 400);
    const errJson = (await rejected.json()) as { error: { type: string } };
    assert.equal(errJson.error.type, "invalid_request_error");
    assert.equal(seenChatBodies.length, 3);

    // Different account has isolated cache key and fetches /models separately
    const otherFetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth({ userId: "acct_b" }),
      options: resolvePluginOptions(),
      thinkingCache: cache,
      fetchImpl: mockFetch,
      now: () => clock,
    });
    await otherFetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.1-ctyun-oc" }),
    });
    assert.equal(modelsCalls, 2);

    // Unknown model within unknownRecheckCooldownMs does NOT re-fetch
    await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "Brand-New-Model", reasoning_effort: "high" }),
    });
    assert.equal(modelsCalls, 2);

    // After unknownRecheckCooldownMs, unknown model triggers recheck
    clock += 61_000;
    await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "Brand-New-Model", reasoning_effort: "high" }),
    });
    assert.equal(modelsCalls, 3);
  });

  it("degrades gracefully on /models 500 with failure cooldown and retains stale rules", async () => {
    let clock = 10_000;
    let loadCalls = 0;
    const cache = createModelThinkingCache({
      ttlMs: 60_000,
      failureCooldownMs: 60_000,
      now: () => clock,
    });
    const key = makeThinkingCacheKey("u1", "1.13.0");
    const auth = makeAuth({ userId: "u1" });

    // 1. Cold start failure degrades cleanly and enters failure cooldown
    const res1 = await cache.resolve({
      key,
      model: "Qwen3.8-27B-TokenPlan",
      load: async () => {
        loadCalls += 1;
        throw new Error("HTTP 500");
      },
    });
    assert.equal(loadCalls, 1);
    assert.deepEqual(res1, { known: false, thinking: undefined });

    const res2 = await cache.resolve({
      key,
      model: "Qwen3.8-27B-TokenPlan",
      load: async () => {
        loadCalls += 1;
        return { thinkingByModel: new Map(), auth };
      },
    });
    assert.equal(loadCalls, 1); // cooldown prevented retry
    assert.deepEqual(res2, { known: false, thinking: undefined });

    // 2. Populate cache, expire TTL, then fail refresh -> stale entry retained
    const cfg = { switchable: true, efforts: ["low", "xhigh"], defaultEffort: "low" };
    cache.set(key, new Map([["Qwen3.8-27B-TokenPlan", cfg]]), clock);
    clock += 61_000;
    const stale = await cache.resolve({
      key,
      model: "Qwen3.8-27B-TokenPlan",
      load: async () => {
        loadCalls += 1;
        throw new Error("timeout");
      },
    });
    assert.equal(loadCalls, 2);
    assert.equal(stale.known, true);
    assert.deepEqual(stale.thinking, cfg);
  });

  it("propagates token rotation from lazy /models 401 refresh and surfaces signIn expired", async () => {
    let auth = makeAuth({ access: "old_tok" });
    let seenChatToken = "";
    const cache = createModelThinkingCache();

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/oauth/access_token")) {
        return new Response(
          JSON.stringify({ x_cf_token: "fresh_tok", x_cf_refresh_token: "fresh_ref" }),
          { status: 200 },
        );
      }
      const h = new Headers(init?.headers);
      if (url.includes("/modelmgr/")) {
        if (h.get("x-cf-token") === "old_tok") {
          return new Response("unauthorized", { status: 401 });
        }
        return new Response(JSON.stringify(REAL_MODEL_FIXTURE), { status: 200 });
      }
      seenChatToken = h.get("x-cf-token") ?? "";
      return new Response('{"id":"ok"}', { status: 200 });
    };

    const fetcher = createCodeFreeFetch({
      getAuth: async () => ({ ...auth }),
      options: resolvePluginOptions(),
      thinkingCache: cache,
      refresher: createAuthRefresher({
        getAuth: async () => ({ ...auth }),
        client: {
          auth: {
            set: async ({ body }) => {
              auth = { ...body };
            },
          },
        },
        fetchImpl: mockFetch,
      }),
      fetchImpl: mockFetch,
    });

    const res = await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "Qwen3.8-27B-TokenPlan", reasoning_effort: "low" }),
    });
    assert.equal(res.status, 200);
    assert.equal(seenChatToken, "fresh_tok");

    // Expired refresh during lazy /models fetch -> HTTP 401 with X-Magpie-Sign-In: expired
    const expCache = createModelThinkingCache();
    const expFetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth({ access: "stale" }),
      options: resolvePluginOptions(),
      thinkingCache: expCache,
      refresher: {
        ensureValidAuth: async (opts) => {
          if (opts?.force) {
            throw new CodeFreeAuthError("expired", { status: 401, signIn: "expired" });
          }
          return makeAuth({ access: "stale" });
        },
      },
      fetchImpl: async (input) => {
        if (String(input).includes("/modelmgr/")) {
          return new Response("unauthorized", { status: 401 });
        }
        return new Response("should not be called", { status: 500 });
      },
    });
    const expRes = await expFetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "Qwen3.8-27B-TokenPlan" }),
    });
    assert.equal(expRes.status, 401);
    assert.equal(expRes.headers.get(MAGPIE_SIGN_IN_HEADER), "expired");
  });
});
