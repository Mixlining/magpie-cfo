import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractChatMeta } from "../src/body.ts";

describe("body metadata scanner", () => {
  it("extracts top-level model and stream from strings, Uint8Array, and ArrayBuffer", () => {
    const payload = JSON.stringify({
      model: "deepseek-chat",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.deepEqual(extractChatMeta(payload), { model: "deepseek-chat", stream: true });

    const bytes = new TextEncoder().encode(payload);
    assert.deepEqual(extractChatMeta(bytes), { model: "deepseek-chat", stream: true });

    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    assert.deepEqual(extractChatMeta(buffer), { model: "deepseek-chat", stream: true });
  });

  it("ignores nested model and stream fields and handles escaped strings", () => {
    const payload = JSON.stringify({
      messages: [
        { role: "system", content: 'use {"model":"evil","stream":true}' },
        { role: "user", model: "wrong-nested", stream: true, content: "ok" },
      ],
      tools: [{ type: "function", function: { name: "f", parameters: { stream: true } } }],
      model: 'claude-"3.5"\\sonnet',
      stream: false,
    });
    assert.deepEqual(extractChatMeta(payload), {
      model: 'claude-"3.5"\\sonnet',
      stream: false,
    });
  });

  it("defaults stream to false when omitted and survives malformed JSON", () => {
    assert.deepEqual(extractChatMeta('{"model":"gpt-4o"}'), { model: "gpt-4o", stream: false });
    assert.deepEqual(extractChatMeta('{"model":"gpt-4o","stream":truefoo}'), {
      model: "gpt-4o",
      stream: false,
    });
    assert.deepEqual(extractChatMeta('{"model":"gpt-4o","stream":"true"}'), {
      model: "gpt-4o",
      stream: false,
    });
    assert.deepEqual(extractChatMeta("not json"), { stream: false });
    assert.deepEqual(extractChatMeta("[]"), { stream: false });
    assert.deepEqual(extractChatMeta(""), { stream: false });
    assert.deepEqual(extractChatMeta(null), { stream: false });
    assert.deepEqual(extractChatMeta(undefined), { stream: false });
  });

  it("handles large payloads without failing", () => {
    const largeContent = "x".repeat(512 * 1024);
    const payload = JSON.stringify({
      messages: [{ role: "user", content: largeContent }],
      model: "codefree-coder",
      stream: true,
    });
    assert.deepEqual(extractChatMeta(payload), { model: "codefree-coder", stream: true });
  });
});
