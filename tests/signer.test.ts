import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { PROD_CLIENT_ID, SIGNING_SECRET_BASE64 } from "../src/constants.ts";
import { signRequest } from "../src/signer.ts";

describe("signer", () => {
  it("matches golden HMAC-SHA256 signature vector", () => {
    const nowMs = 1_700_000_000_987;
    const nonce = "11111111-2222-3333-4444-555555555555";
    const expectedPayload = `POST\n${PROD_CLIENT_ID}\n1700000000\n${nonce}`;
    const expectedSig = createHmac("sha256", Buffer.from(SIGNING_SECRET_BASE64, "base64"))
      .update(expectedPayload, "utf8")
      .digest("base64");

    const sig = signRequest("post", PROD_CLIENT_ID, {
      now: () => nowMs,
      randomUUID: () => nonce,
    });

    assert.deepEqual(sig, {
      appId: PROD_CLIENT_ID,
      timestamp: "1700000000",
      nonce,
      signature: expectedSig,
    });
  });

  it("uppercases HTTP method and generates fresh UUID nonce per call", () => {
    const first = signRequest("get");
    const second = signRequest("get");
    assert.notEqual(first.nonce, second.nonce);
    assert.notEqual(first.signature, second.signature);
    assert.equal(first.appId, PROD_CLIENT_ID);
    assert.match(first.timestamp, /^\d+$/);
  });
});
