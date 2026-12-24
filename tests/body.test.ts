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
    assert.deepEqual(extractChatMeta(payload), {
      model: "deepseek-chat",
      stream: true,
      hasThinkingFields: false,
    });

    const bytes = new TextEncoder().encode(payload);
    assert.deepEqual(extractChatMeta(bytes), {
      model: "deepseek-chat",
      stream: true,
      hasThinkingFields: false,
    });

    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    assert.deepEqual(extractChatMeta(buffer), {
      model: "deepseek-chat",
      stream: true,
      hasThinkingFields: false,
    });
  });

  it("ignores nested model, stream, and thinking fields and handles escaped strings", () => {
    const payload = JSON.stringify({
      messages: [
        { role: "system", content: 'use {"model":"evil","stream":true,"reasoning_effort":"max"}' },
        {
          role: "user",
          model: "wrong-nested",
          stream: true,
          reasoning_effort: "high",
          content: "ok",
        },
      ],
      tools: [
        { type: "function", function: { name: "f", parameters: { stream: true, thinking: {} } } },
      ],
      model: 'claude-"3.5"\\sonnet',
      stream: false,
    });
    assert.deepEqual(extractChatMeta(payload), {
      model: 'claude-"3.5"\\sonnet',
      stream: false,
      hasThinkingFields: false,
    });
  });

  it("detects top-level thinking keys even after model and stream", () => {
    for (const key of [
      "reasoning_effort",
      "reasoning",
      "chat_template_kwargs",
      "enable_thinking",
      "thinking",
    ]) {
      const payload = JSON.stringify({
        model: "m1",
        stream: true,
        messages: [],
        [key]: key === "reasoning_effort" ? "high" : key === "enable_thinking" ? true : {},
      });
      assert.deepEqual(
        extractChatMeta(payload),
        { model: "m1", stream: true, hasThinkingFields: true },
        `failed to detect ${key}`,
      );
    }
  });

  it("defaults stream to false when omitted and survives malformed JSON", () => {
    assert.deepEqual(extractChatMeta('{"model":"gpt-4o"}'), {
      model: "gpt-4o",
      stream: false,
      hasThinkingFields: false,
    });
    assert.deepEqual(extractChatMeta('{"model":"gpt-4o","stream":truefoo}'), {
      model: "gpt-4o",
      stream: false,
      hasThinkingFields: false,
    });
    assert.deepEqual(extractChatMeta('{"model":"gpt-4o","stream":"true"}'), {
      model: "gpt-4o",
      stream: false,
      hasThinkingFields: false,
    });
    assert.deepEqual(extractChatMeta("not json"), { stream: false, hasThinkingFields: false });
    assert.deepEqual(extractChatMeta("[]"), { stream: false, hasThinkingFields: false });
    assert.deepEqual(extractChatMeta(""), { stream: false, hasThinkingFields: false });
    assert.deepEqual(extractChatMeta(null), { stream: false, hasThinkingFields: false });
    assert.deepEqual(extractChatMeta(undefined), { stream: false, hasThinkingFields: false });
  });

  it("handles large payloads without failing", () => {
    const largeContent = "x".repeat(512 * 1024);
    const payload = JSON.stringify({
      messages: [{ role: "user", content: largeContent }],
      model: "codefree-coder",
      stream: true,
    });
    assert.deepEqual(extractChatMeta(payload), {
      model: "codefree-coder",
      stream: true,
      hasThinkingFields: false,
    });
  });
});
