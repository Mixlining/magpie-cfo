import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  OAUTH_REDIRECT_URI,
  PKCE_ALPHABET,
  PROD_BASE_URL,
  PROD_CLIENT_ID,
} from "../src/constants.ts";
import {
  buildAuthorizeUrl,
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
  parseCodeInput,
} from "../src/pkce.ts";

describe("pkce", () => {
  it("generates a 64-character verifier from the RFC 7636 alphabet", () => {
    const verifier = generateCodeVerifier();
    assert.equal(verifier.length, 64);
    for (const ch of verifier) {
      assert.ok(PKCE_ALPHABET.includes(ch), `unexpected char ${ch}`);
    }
  });

  it("maps random bytes deterministically via modulo 66", () => {
    const verifier = generateCodeVerifier((size) => {
      const buf = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) {
        buf[i] = i;
      }
      return buf;
    });
    assert.equal(verifier.length, 64);
    assert.equal(verifier[0], PKCE_ALPHABET[0]);
    assert.equal(verifier[63], PKCE_ALPHABET[63]);
  });

  it("computes unpadded base64url SHA-256 code challenge", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const expected = createHash("sha256").update(verifier, "utf8").digest("base64url");
    assert.equal(generateCodeChallenge(verifier), expected);
    assert.equal(generateCodeChallenge(verifier).includes("="), false);
    assert.equal(generateCodeChallenge(verifier).includes("+"), false);
    assert.equal(generateCodeChallenge(verifier).includes("/"), false);
  });

  it("generates random ports within 10000..60000 and 4-digit random codes", () => {
    for (let i = 0; i < 100; i += 1) {
      const { port, randomCode } = generateState();
      assert.ok(port >= 10_000 && port <= 60_000, `port out of range: ${port}`);
      assert.match(randomCode, /^[1-9]\d{3}$/);
    }
  });

  it("encodes state as standard base64 of the local callback URL", () => {
    const result = generateState({ port: 43210, randomCode: "7890" });
    const expectedUrl = "http://127.0.0.1:43210/oauth2callback?from=codefree-o&randomCode=7890";
    assert.equal(result.callbackUrl, expectedUrl);
    assert.equal(result.state, Buffer.from(expectedUrl, "utf8").toString("base64"));
    assert.equal(Buffer.from(result.state, "base64").toString("utf8"), expectedUrl);
    // Standard base64 must preserve padding '=' when input length % 3 !== 0.
    assert.equal(result.state.endsWith("="), expectedUrl.length % 3 !== 0);
  });

  it("builds the authorize URL with required OAuth2 + PKCE params", () => {
    const urlStr = buildAuthorizeUrl({
      state: "STATE_VAL",
      codeChallenge: "CHALLENGE_VAL",
    });
    const parsed = new URL(urlStr);
    assert.equal(parsed.origin, PROD_BASE_URL);
    assert.equal(parsed.pathname, "/login/oauth/authorize");
    assert.equal(parsed.searchParams.get("client_id"), PROD_CLIENT_ID);
    assert.equal(parsed.searchParams.get("redirect_uri"), OAUTH_REDIRECT_URI);
    assert.equal(parsed.searchParams.get("response_type"), "code");
    assert.equal(parsed.searchParams.get("state"), "STATE_VAL");
    assert.equal(parsed.searchParams.get("code_challenge"), "CHALLENGE_VAL");
    assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
  });

  it("parses bare code, full redirect URL, and query strings", () => {
    assert.equal(parseCodeInput("  abc123XYZ  "), "abc123XYZ");
    assert.equal(
      parseCodeInput(
        "http://127.0.0.1:51234/oauth2callback?from=codefree-o&randomCode=1234&code=my_code_42&state=xyz",
      ),
      "my_code_42",
    );
    assert.equal(parseCodeInput("?code=query_code_1&state=foo"), "query_code_1");
    assert.equal(parseCodeInput("code=bare_param&state=bar"), "bare_param");
  });

  it("rejects empty input, whitespace inside code, missing code, and OAuth errors", () => {
    assert.throws(() => parseCodeInput("   "), /empty/i);
    assert.throws(() => parseCodeInput("abc def"), /whitespace/i);
    assert.throws(() => parseCodeInput("http://127.0.0.1:12345/oauth2callback?state=abc"), /code/i);
    assert.throws(
      () =>
        parseCodeInput(
          "http://127.0.0.1:12345/oauth2callback?error=access_denied&error_description=user+cancelled",
        ),
      /access_denied.*user cancelled/,
    );
  });
});
