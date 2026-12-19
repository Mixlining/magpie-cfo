import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PROD_CLIENT_ID, PROD_CLIENT_SECRET } from "../src/constants.ts";
import {
  createAuthRefresher,
  exchangeAuthorizationCode,
  extractUserId,
  normalizeUserId,
  parseTokenResponseQn,
  refreshAccessToken,
  toAuthRecord,
} from "../src/oauth.ts";
import type { CodeFreeOAuthAuth, FetchLike } from "../src/types.ts";
import { CodeFreeAuthError } from "../src/types.ts";

describe("oauth token parsing", () => {
  it("normalizes and prioritizes userId fields while preserving leading zeros", () => {
    assert.equal(normalizeUserId("00123"), "00123");
    assert.equal(normalizeUserId(" 0 "), "");
    assert.equal(normalizeUserId(0), "");
    assert.equal(normalizeUserId(-1), "");
    assert.equal(normalizeUserId(42), "42");
    assert.equal(extractUserId({ id: "0", userId: "u2", user_id: "u3", uid: "u4" }), "u2");
    assert.equal(extractUserId({ id: 99, userId: "u2" }), "99");
    assert.equal(extractUserId({ uid: "u4" }), "u4");
  });

  it("enforces Qn access_token, refresh_token, and expiry priority ladders", () => {
    const primary = parseTokenResponseQn({
      x_cf_token: "xt",
      cf_token: "ct",
      access_token: "at",
      token_type: "cf_token",
      x_cf_refresh_token: "xr",
      refresh_token: "rt",
      x_cf_token_expires_in: 3600,
      cf_token_expires_in: 1800,
      x_cf_refresh_token_expires_in: "86400",
      user_id: "777",
    });
    assert.equal(primary.cfToken, "xt");
    assert.equal(primary.refreshCfToken, "xr");
    assert.equal(primary.expiresIn, 3600);
    assert.equal(primary.refreshCfTokenExpiresIn, 86400);
    assert.equal(primary.userId, "777");

    const fallback = parseTokenResponseQn({
      access_token: "cf_from_access",
      token_type: "cf_token",
      cf_token_refresh_token: "cfr",
    });
    assert.equal(fallback.cfToken, "cf_from_access");
    assert.equal(fallback.refreshCfToken, "cfr");
    assert.equal(fallback.expiresIn, 7200);
    assert.equal(fallback.refreshCfTokenExpiresIn, 604800);

    // access_token without token_type === "cf_token" MUST be rejected by Qn parser.
    assert.throws(
      () => parseTokenResponseQn({ access_token: "bearer_at", refresh_token: "r" }),
      /x_cf_token/,
    );
    assert.throws(() => parseTokenResponseQn({ x_cf_token: "xt" }), /x_cf_refresh_token/);
  });

  it("exchanges code via Hf path (access_token -> GET /user) and preserves token userId", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url.endsWith("/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "oauth_at", user_id: "token_user_1" }), {
          status: 200,
        });
      }
      if (url.endsWith("/user")) {
        return new Response(
          JSON.stringify({
            id: "profile_user_2",
            x_cf_token: "cf_tok_1",
            x_cf_refresh_token: "cf_ref_1",
            x_cf_token_expires_in: 1200,
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const parsed = await exchangeAuthorizationCode(
      { code: "code123", codeVerifier: "verifier123" },
      { fetchImpl: mockFetch },
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.headers.get("content-type"), "application/x-www-form-urlencoded");
    const form = new URLSearchParams(calls[0]?.body ?? "");
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("client_id"), PROD_CLIENT_ID);
    assert.equal(form.get("code"), "code123");
    assert.equal(form.get("code_verifier"), "verifier123");
    assert.equal(calls[1]?.headers.get("authorization"), "Bearer oauth_at");
    assert.equal(parsed.cfToken, "cf_tok_1");
    assert.equal(parsed.refreshCfToken, "cf_ref_1");
    assert.equal(parsed.userId, "token_user_1");
  });

  it("exchanges code via Qn path and falls back to GET /user when userId is absent", async () => {
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/oauth/access_token")) {
        return new Response(
          JSON.stringify({
            x_cf_token: "cf_tok_q",
            x_cf_refresh_token: "cf_ref_q",
            x_cf_token_expires_in: 900,
          }),
          { status: 200 },
        );
      }
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer cf_tok_q");
      return new Response(
        JSON.stringify({
          id: "888",
          x_cf_token: "cf_tok_q_unused",
          x_cf_refresh_token: "cf_ref_q_unused",
        }),
        { status: 200 },
      );
    };

    const parsed = await exchangeAuthorizationCode(
      { code: "codeQ", codeVerifier: "verifierQ" },
      { fetchImpl: mockFetch },
    );
    assert.equal(parsed.cfToken, "cf_tok_q");
    assert.equal(parsed.refreshCfToken, "cf_ref_q");
    assert.equal(parsed.expiresIn, 900);
    assert.equal(parsed.userId, "888");
  });

  it("refreshes tokens using refresh_x_cf_token and maps 400/401 to signIn expired", async () => {
    let seenBody = "";
    const okFetch: FetchLike = async (_input, init) => {
      seenBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          x_cf_token: "new_tok",
          x_cf_refresh_token: "new_ref",
          x_cf_token_expires_in: 3600,
        }),
        { status: 200 },
      );
    };

    const refreshed = await refreshAccessToken("old_ref", { fetchImpl: okFetch });
    const form = new URLSearchParams(seenBody);
    assert.equal(form.get("grant_type"), "refresh_x_cf_token");
    assert.equal(form.get("client_id"), PROD_CLIENT_ID);
    assert.equal(form.get("x_cf_refresh_token"), "old_ref");
    assert.equal(form.get("client_secret"), PROD_CLIENT_SECRET);
    assert.equal(refreshed.cfToken, "new_tok");

    for (const status of [400, 401]) {
      const errFetch: FetchLike = async () => new Response("expired", { status });
      await assert.rejects(
        () => refreshAccessToken("dead_ref", { fetchImpl: errFetch }),
        (err: unknown) => err instanceof CodeFreeAuthError && err.signIn === "expired",
      );
    }

    const transientFetch: FetchLike = async () => new Response("boom", { status: 503 });
    await assert.rejects(
      () => refreshAccessToken("ref", { fetchImpl: transientFetch }),
      (err: unknown) => err instanceof CodeFreeAuthError && err.signIn === undefined,
    );
  });

  it("deduplicates concurrent 401 refreshes via client.auth.lock and fallback single-flight", async () => {
    const initial: CodeFreeOAuthAuth = {
      type: "oauth",
      access: "tok_old",
      refresh: "ref_old",
      expires: 2_000_000_000_000,
      userId: "u1",
    };
    let stored: CodeFreeOAuthAuth = { ...initial };
    let lockChain = Promise.resolve();
    let refreshCalls = 0;

    const refresher = createAuthRefresher({
      getAuth: async () => ({ ...stored }),
      client: {
        auth: {
          set: async ({ body }) => {
            stored = { ...body };
          },
          lock: async (_args, fn) => {
            const run = lockChain.then(() => fn({ ...stored }));
            lockChain = run.then(
              () => undefined,
              () => undefined,
            );
            return run;
          },
        },
      },
      fetchImpl: async () => {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            x_cf_token: "tok_new",
            x_cf_refresh_token: "ref_new",
            x_cf_token_expires_in: 7200,
          }),
          { status: 200 },
        );
      },
      now: () => 1_700_000_000_000,
    });

    const [a, b, c] = await Promise.all([
      refresher.ensureValidAuth({ force: true, failedAccessToken: "tok_old" }),
      refresher.ensureValidAuth({ force: true, failedAccessToken: "tok_old" }),
      refresher.ensureValidAuth({ force: true, failedAccessToken: "tok_old" }),
    ]);

    assert.equal(refreshCalls, 1);
    assert.equal(a.access, "tok_new");
    assert.equal(b.access, "tok_new");
    assert.equal(c.access, "tok_new");
    assert.equal(stored.refresh, "ref_new");

    // Stubbed lock (never invokes fn) must fall back to in-process single-flight.
    let fallbackRefreshCalls = 0;
    let fallbackStored: CodeFreeOAuthAuth = { ...initial };
    const fallbackRefresher = createAuthRefresher({
      getAuth: async () => ({ ...fallbackStored }),
      client: {
        auth: {
          set: async ({ body }) => {
            fallbackStored = { ...body };
          },
          lock: async () => undefined as never,
        },
      },
      fetchImpl: async () => {
        fallbackRefreshCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            x_cf_token: "tok_fb",
            x_cf_refresh_token: "ref_fb",
            x_cf_token_expires_in: 7200,
          }),
          { status: 200 },
        );
      },
      now: () => 1_700_000_000_000,
    });

    const [x, y] = await Promise.all([
      fallbackRefresher.ensureValidAuth({ force: true, failedAccessToken: "tok_old" }),
      fallbackRefresher.ensureValidAuth({ force: true, failedAccessToken: "tok_old" }),
    ]);
    assert.equal(fallbackRefreshCalls, 1);
    assert.equal(x.access, "tok_fb");
    assert.equal(y.access, "tok_fb");
  });

  it("falls through empty/whitespace token strings to next priority key (Bug 2)", () => {
    const parsed = parseTokenResponseQn({
      x_cf_token: "   ",
      cf_token: "fallback_tok",
      x_cf_refresh_token: "",
      refresh_token: "fallback_ref",
    });
    assert.equal(parsed.cfToken, "fallback_tok");
    assert.equal(parsed.refreshCfToken, "fallback_ref");
  });

  it("routes token_type=cf_token directly to Qn path without calling /user (Bug 3)", async () => {
    const calls: string[] = [];
    const parsed = await exchangeAuthorizationCode(
      { code: "code_cf", codeVerifier: "verifier_cf" },
      {
        fetchImpl: async (input) => {
          const url = String(input);
          calls.push(url);
          return new Response(
            JSON.stringify({
              access_token: "cf_tok_direct",
              token_type: "cf_token",
              x_cf_refresh_token: "cf_ref_direct",
              id: "99",
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(parsed.cfToken, "cf_tok_direct");
    assert.equal(parsed.refreshCfToken, "cf_ref_direct");
    assert.equal(parsed.userId, "99");
  });

  it("does not resurrect stale cached token after re-login and avoids redundant getAuth inside lock (Bug 1)", async () => {
    let getAuthCalls = 0;
    let stored: CodeFreeOAuthAuth = {
      type: "oauth",
      access: "T0",
      refresh: "R0",
      expires: 2_000_000_000_000,
      userId: "u1",
    };
    const seenRefreshTokens: string[] = [];

    const refresher = createAuthRefresher({
      getAuth: async () => {
        getAuthCalls += 1;
        return { ...stored };
      },
      client: {
        auth: {
          set: async ({ body }) => {
            stored = { ...body };
          },
          lock: async (_args, fn) => fn({ ...stored }),
        },
      },
      fetchImpl: async (_input, init) => {
        const ref = new URLSearchParams(String(init?.body ?? "")).get("x_cf_refresh_token") ?? "";
        seenRefreshTokens.push(ref);
        const nextTok = ref === "R0" ? "T1" : "T3";
        const nextRef = ref === "R0" ? "R1" : "R3";
        return new Response(JSON.stringify({ x_cf_token: nextTok, x_cf_refresh_token: nextRef }), {
          status: 200,
        });
      },
      now: () => 1_700_000_000_000,
    });

    // First rotation: T0 -> T1
    const first = await refresher.ensureValidAuth({ force: true, failedAccessToken: "T0" });
    assert.equal(first.access, "T1");
    assert.equal(getAuthCalls, 1); // Only initial read; refreshLocked reused `stored`.

    // User re-signs in with T2 / R2, then T2 hits 401. Must refresh R2 -> T3, NOT return T1!
    stored = {
      type: "oauth",
      access: "T2",
      refresh: "R2",
      expires: 2_000_000_000_000,
      userId: "u1",
    };
    const second = await refresher.ensureValidAuth({ force: true, failedAccessToken: "T2" });
    assert.equal(second.access, "T3");
    assert.deepEqual(seenRefreshTokens, ["R0", "R2"]);
  });

  it("produces OpenCode 2.x / Magpie compatible auth records", () => {
    const rec = toAuthRecord(
      {
        cfToken: "cf_a",
        refreshCfToken: "cf_r",
        expiresIn: 600,
        refreshCfTokenExpiresIn: 3600,
        userId: "42",
      },
      1_000_000,
    );
    assert.equal(rec.type, "oauth");
    assert.equal(rec.access, "cf_a");
    assert.equal(rec.refresh, "cf_r");
    assert.equal(rec.expires, 1_600_000);
    assert.equal(rec.refreshExpires, 4_600_000);
    assert.equal(rec.userId, "42");
    assert.equal(rec.uid, "42");
    assert.equal(rec.accountId, "42");
    assert.equal(rec.name, "CodeFree (42)");
  });
});
