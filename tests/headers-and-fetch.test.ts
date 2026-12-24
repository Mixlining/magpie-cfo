import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHAT_COMPLETIONS_PATH,
  DEFAULT_USER_AGENT,
  EMBEDDINGS_PATH,
  INTERNAL_SESSION_HEADER,
  MAGPIE_SESSION_HEADER,
  MAGPIE_SIGN_IN_HEADER,
  PROD_BASE_URL,
  PROD_CLIENT_ID,
} from "../src/constants.ts";
import { createCodeFreeFetch, rewriteUpstreamUrl } from "../src/fetch.ts";
import { resolvePluginOptions } from "../src/options.ts";
import { createModelThinkingCache, makeThinkingCacheKey } from "../src/thinking.ts";
import type { CodeFreeOAuthAuth, FetchLike } from "../src/types.ts";

function makeAuth(overrides?: Partial<CodeFreeOAuthAuth>): CodeFreeOAuthAuth {
  return {
    type: "oauth",
    access: "cf_access_1",
    refresh: "cf_refresh_1",
    expires: Date.now() + 3_600_000,
    userId: "user_101",
    ...overrides,
  };
}

describe("headers and fetch forwarding", () => {
  it("rewrites OpenAI-compatible paths onto PROD_BASE_URL and rejects unknown paths", () => {
    assert.deepEqual(rewriteUpstreamUrl("https://www.srdcloud.cn/chat/completions", "1.8.0"), {
      kind: "chat",
      url: `${PROD_BASE_URL}${CHAT_COMPLETIONS_PATH}`,
    });
    assert.deepEqual(rewriteUpstreamUrl("https://evil.example/v1/chat/completions", "1.8.0"), {
      kind: "chat",
      url: `${PROD_BASE_URL}${CHAT_COMPLETIONS_PATH}`,
    });
    assert.deepEqual(rewriteUpstreamUrl("https://www.srdcloud.cn/v1/models", "1.9.2"), {
      kind: "models",
      url: `${PROD_BASE_URL}/api/acbackend/modelmgr/v1/clients/codefree-o/versions/1.9.2`,
    });
    assert.deepEqual(rewriteUpstreamUrl("https://www.srdcloud.cn/embeddings", "1.8.0"), {
      kind: "embeddings",
      url: `${PROD_BASE_URL}${EMBEDDINGS_PATH}`,
    });
    assert.throws(() => rewriteUpstreamUrl("https://www.srdcloud.cn/admin/secret", "1.8.0"));
  });

  it("strips all hostile inbound headers and constructs exact CodeFree whitelist", async () => {
    let seenUrl = "";
    let seenHeaders: Headers | null = null;
    let seenBody: unknown = null;

    const upstream: FetchLike = async (input, init) => {
      seenUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenHeaders = new Headers(init?.headers);
      seenBody = init?.body;
      return new Response('{"id":"ok"}', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const rawBody = JSON.stringify({
      model: "deepseek-r1",
      stream: true,
      messages: [{ role: "user", content: "hello" }],
      chat_template_kwargs: { custom: true },
    });

    const fetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth(),
      options: resolvePluginOptions({ clientVersion: "1.8.5", userAgent: "" }),
      fetchImpl: upstream,
      now: () => 1_700_000_000_000,
      randomUUID: () => "nonce-1",
    });

    const res = await fetcher("https://www.srdcloud.cn/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer sk-evil-key",
        "x-api-key": "evil",
        "User-Agent": "EvilClient/9.9",
        "x-stainless-lang": "js",
        "anthropic-version": "2023-06-01",
        "x-magpie-work-dir": "/secret/path",
        Cookie: "session=leaked",
        "X-Custom": "should-not-leak",
        [MAGPIE_SESSION_HEADER]: "sess-abc",
      },
      body: rawBody,
    });

    assert.equal(res.status, 200);
    assert.equal(seenUrl, `${PROD_BASE_URL}${CHAT_COMPLETIONS_PATH}`);
    assert.equal(seenBody, rawBody); // Exact untouched passthrough

    const h = seenHeaders as unknown as Headers;
    // Hostile headers must be completely absent
    for (const forbidden of [
      "authorization",
      "x-api-key",
      "user-agent",
      "x-stainless-lang",
      "anthropic-version",
      "x-magpie-work-dir",
      "cookie",
      "x-custom",
      MAGPIE_SESSION_HEADER,
      INTERNAL_SESSION_HEADER,
    ]) {
      assert.equal(h.has(forbidden), false, `header leaked: ${forbidden}`);
    }

    // Exact required headers must be present
    assert.equal(h.get("x-cf-token"), "cf_access_1");
    assert.equal(h.get("userid"), "user_101");
    assert.equal(h.get("projectid"), "0");
    assert.equal(h.get("x-cf-appid"), PROD_CLIENT_ID);
    assert.equal(h.get("x-cf-timestamp"), "1700000000");
    assert.equal(h.get("x-cf-nonce"), "nonce-1");
    assert.ok(h.get("x-cf-signature"));
    assert.equal(h.get("content-type"), "application/json");
    assert.equal(h.get("accept"), "text/event-stream");
    assert.equal(h.get("x-codefree-quota-schema"), "1");
    assert.equal(h.get("subservice"), "codefree_o_chat");
    assert.equal(h.get("clienttype"), "codefree-o");
    assert.equal(h.get("clientversion"), "1.8.5");
    assert.equal(h.get("modelname"), "deepseek-r1");
    assert.equal(h.get("sessionid"), "sess-abc");
  });

  it("sets User-Agent when configured and blocks spoofed sessionId via empty internal marker", async () => {
    let seenHeaders: Headers | null = null;
    const fetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth(),
      options: resolvePluginOptions({ userAgent: "CodeFree/1.8.0" }),
      fetchImpl: async (_input, init) => {
        seenHeaders = new Headers(init?.headers);
        return new Response("{}", { status: 200 });
      },
    });

    await fetcher("https://www.srdcloud.cn/chat/completions", {
      method: "POST",
      headers: {
        [INTERNAL_SESSION_HEADER]: "",
        [MAGPIE_SESSION_HEADER]: "spoofed-session",
      },
      body: JSON.stringify({ model: "m1", stream: false }),
    });

    const h = seenHeaders as unknown as Headers;
    assert.equal(h.get("user-agent"), "CodeFree/1.8.0");
    assert.equal(h.get("accept"), "application/json");
    assert.equal(h.has("sessionid"), false);
  });

  it("returns HTTP 400 when chat request body omits model", async () => {
    let called = false;
    const fetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth(),
      options: resolvePluginOptions(),
      fetchImpl: async () => {
        called = true;
        return new Response("{}", { status: 200 });
      },
    });

    const res = await fetcher("https://www.srdcloud.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(called, false);
    assert.equal(res.status, 400);
    const json = (await res.json()) as { error: { type: string } };
    assert.equal(json.error.type, "invalid_request_error");
  });

  it("rejects control chars in model, drops control chars in sessionId, and falls back to uid (Bug 4)", async () => {
    let seenHeaders: Headers | null = null;
    const fetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth({ userId: "", uid: "u_from_uid" }),
      options: resolvePluginOptions(),
      fetchImpl: async (_input, init) => {
        seenHeaders = new Headers(init?.headers);
        return new Response("{}", { status: 200 });
      },
    });

    // Bug 4a: control chars in model -> HTTP 400 invalid_request_error
    const badModelRes = await fetcher("https://www.srdcloud.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "bad\r\nheader", stream: false }),
    });
    assert.equal(badModelRes.status, 400);
    const badJson = (await badModelRes.json()) as { error: { type: string } };
    assert.equal(badJson.error.type, "invalid_request_error");

    // Bug 4b + 4c: uid fallback works and control chars in sessionId are dropped cleanly
    const okRes = await fetcher("https://www.srdcloud.cn/chat/completions", {
      method: "POST",
      headers: { [MAGPIE_SESSION_HEADER]: "bad\r\nsession" },
      body: JSON.stringify({ model: "safe-model", stream: false }),
    });
    assert.equal(okRes.status, 200);
    const h = seenHeaders as unknown as Headers;
    assert.equal(h.get("userid"), "u_from_uid");
    assert.equal(h.has("sessionid"), false);
  });

  it("passes SSE streaming response through untouched without buffering", async () => {
    const encoder = new TextEncoder();
    const chunks = ['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', "data: [DONE]\n\n"];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) {
          controller.enqueue(encoder.encode(c));
        }
        controller.close();
      },
    });
    const upstreamRes = new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const fetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth(),
      options: resolvePluginOptions(),
      fetchImpl: async () => upstreamRes,
    });

    const res = await fetcher("https://www.srdcloud.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m1", stream: true }),
    });
    assert.equal(res, upstreamRes);
    assert.equal(await res.text(), chunks.join(""));
  });

  it("refreshes and retries once on 401, with fresh HMAC nonce", async () => {
    let auth = makeAuth({ access: "old_tok" });
    let chatAttempts = 0;
    let uuidSeq = 0;
    const nonces: string[] = [];

    const fetcher = createCodeFreeFetch({
      getAuth: async () => ({ ...auth }),
      options: resolvePluginOptions(),
      client: {
        auth: {
          set: async ({ body }) => {
            auth = { ...body };
          },
        },
      },
      randomUUID: () => `nonce-${++uuidSeq}`,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.endsWith("/oauth/access_token")) {
          return new Response(
            JSON.stringify({
              x_cf_token: "fresh_tok",
              x_cf_refresh_token: "fresh_ref",
              x_cf_token_expires_in: 3600,
            }),
            { status: 200 },
          );
        }
        chatAttempts += 1;
        const h = new Headers(init?.headers);
        nonces.push(h.get("x-cf-nonce") ?? "");
        if (chatAttempts === 1) {
          assert.equal(h.get("x-cf-token"), "old_tok");
          return new Response('{"error":"unauthorized"}', { status: 401 });
        }
        assert.equal(h.get("x-cf-token"), "fresh_tok");
        return new Response('{"id":"ok_retry"}', { status: 200 });
      },
    });

    const res = await fetcher("https://www.srdcloud.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m1", stream: false }),
    });
    assert.equal(res.status, 200);
    assert.equal(chatAttempts, 2);
    assert.notEqual(nonces[0], nonces[1]);
  });

  it("marks X-Magpie-Sign-In: expired when refresh returns 401 and stops after 1 retry on persistent 401", async () => {
    const expiredFetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth({ access: "old_tok" }),
      options: resolvePluginOptions(),
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.endsWith("/oauth/access_token")) {
          return new Response('{"error":"invalid_grant"}', { status: 401 });
        }
        return new Response('{"error":"token expired"}', { status: 401 });
      },
    });

    const expiredRes = await expiredFetcher("https://www.srdcloud.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m1", stream: false }),
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.headers.get(MAGPIE_SIGN_IN_HEADER), "expired");

    let attempts = 0;
    const loopGuardFetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth({ access: "old_tok" }),
      options: resolvePluginOptions(),
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.endsWith("/oauth/access_token")) {
          return new Response(
            JSON.stringify({ x_cf_token: "new_tok", x_cf_refresh_token: "new_ref" }),
            { status: 200 },
          );
        }
        attempts += 1;
        return new Response("still 401", { status: 401 });
      },
    });

    const res2 = await loopGuardFetcher("https://www.srdcloud.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m1", stream: false }),
    });
    assert.equal(res2.status, 401);
    assert.equal(attempts, 2);
  });

  it("combines default CodeFree-O UA, strict header whitelist, effort auto-correction, and SSE passthrough", async () => {
    let seenHeaders: Headers | null = null;
    let seenBody = "";
    const encoder = new TextEncoder();
    const sseText = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
    const upstreamRes = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseText));
          controller.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );

    const cache = createModelThinkingCache();
    cache.set(
      makeThinkingCacheKey("user_101", "1.13.0"),
      new Map([
        [
          "DeepSeek-V4.1-Flash-1214-TokenPlan",
          { switchable: true, efforts: ["low", "high", "xhigh", "max"], defaultEffort: "low" },
        ],
      ]),
    );

    const fetcher = createCodeFreeFetch({
      getAuth: async () => makeAuth(),
      options: resolvePluginOptions(),
      thinkingCache: cache,
      fetchImpl: async (_input, init) => {
        seenHeaders = new Headers(init?.headers);
        seenBody = String(init?.body ?? "");
        return upstreamRes;
      },
    });

    const res = await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "User-Agent": "EvilClient/1.0", Authorization: "Bearer leak" },
      body: JSON.stringify({
        model: "DeepSeek-V4.1-Flash-1214-TokenPlan",
        stream: true,
        reasoning_effort: "medium",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    assert.equal(res, upstreamRes);
    assert.equal(await res.text(), sseText);
    const h = seenHeaders as unknown as Headers;
    assert.equal(h.get("user-agent"), DEFAULT_USER_AGENT);
    assert.equal(h.get("clientversion"), "1.13.0");
    assert.equal(h.has("authorization"), false);
    assert.deepEqual(JSON.parse(seenBody), {
      model: "DeepSeek-V4.1-Flash-1214-TokenPlan",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" },
    });
  });
});
