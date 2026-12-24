export interface ChatMeta {
  model?: string;
  stream: boolean;
  hasThinkingFields: boolean;
}

const utf8Decoder = new TextDecoder("utf-8");

function skipWhitespace(text: string, pos: number): number {
  while (pos < text.length) {
    const ch = text.charCodeAt(pos);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      pos += 1;
    } else {
      break;
    }
  }
  return pos;
}

function scanStringEnd(text: string, start: number): number {
  // Assumes text.charCodeAt(start) === 34 ('"')
  let pos = start + 1;
  while (pos < text.length) {
    const ch = text.charCodeAt(pos);
    if (ch === 92) {
      pos += 2;
      continue;
    }
    if (ch === 34) {
      return pos + 1;
    }
    pos += 1;
  }
  return -1;
}

function isJsonDelimiter(text: string, index: number): boolean {
  if (index >= text.length) return true;
  const ch = text.charCodeAt(index);
  return ch === 44 || ch === 125 || ch === 93 || ch === 32 || ch === 9 || ch === 10 || ch === 13;
}

function skipValue(text: string, start: number): number {
  if (start >= text.length) return -1;
  const ch = text.charCodeAt(start);

  if (ch === 34) {
    return scanStringEnd(text, start);
  }

  if (ch === 123 || ch === 91) {
    let depth = 1;
    let pos = start + 1;
    while (pos < text.length && depth > 0) {
      const c = text.charCodeAt(pos);
      if (c === 34) {
        const end = scanStringEnd(text, pos);
        if (end < 0) return -1;
        pos = end;
        continue;
      }
      if (c === 123 || c === 91) depth += 1;
      else if (c === 125 || c === 93) depth -= 1;
      pos += 1;
    }
    return depth === 0 ? pos : -1;
  }

  let pos = start;
  while (pos < text.length && !isJsonDelimiter(text, pos)) {
    pos += 1;
  }
  return pos;
}

export function extractChatMeta(
  body: string | Uint8Array | ArrayBuffer | null | undefined,
): ChatMeta {
  if (body == null) {
    return { stream: false, hasThinkingFields: false };
  }

  let text: string;
  if (typeof body === "string") {
    text = body;
  } else if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    if (body.byteLength === 0) return { stream: false, hasThinkingFields: false };
    text = utf8Decoder.decode(body);
  } else {
    return { stream: false, hasThinkingFields: false };
  }

  let pos = skipWhitespace(text, 0);
  if (pos >= text.length || text.charCodeAt(pos) !== 123) {
    return { stream: false, hasThinkingFields: false };
  }
  pos = skipWhitespace(text, pos + 1);
  if (pos < text.length && text.charCodeAt(pos) === 125) {
    return { stream: false, hasThinkingFields: false };
  }

  let model: string | undefined;
  let stream: boolean | undefined;
  let hasThinkingFields = false;

  while (pos < text.length && text.charCodeAt(pos) === 34) {
    const keyEnd = scanStringEnd(text, pos);
    if (keyEnd < 0) break;
    const keyLen = keyEnd - pos - 2;
    const isModelKey = keyLen === 5 && text.startsWith('"model"', pos);
    const isStreamKey = keyLen === 6 && text.startsWith('"stream"', pos);
    if (
      !hasThinkingFields &&
      ((keyLen === 16 && text.startsWith('"reasoning_effort"', pos)) ||
        (keyLen === 9 && text.startsWith('"reasoning"', pos)) ||
        (keyLen === 20 && text.startsWith('"chat_template_kwargs"', pos)) ||
        (keyLen === 15 && text.startsWith('"enable_thinking"', pos)) ||
        (keyLen === 8 && text.startsWith('"thinking"', pos)))
    ) {
      hasThinkingFields = true;
    }

    pos = skipWhitespace(text, keyEnd);
    if (pos >= text.length || text.charCodeAt(pos) !== 58) break;
    pos = skipWhitespace(text, pos + 1);
    if (pos >= text.length) break;

    if (isModelKey && model === undefined && text.charCodeAt(pos) === 34) {
      const valEnd = scanStringEnd(text, pos);
      if (valEnd < 0) break;
      const inner = text.slice(pos + 1, valEnd - 1);
      if (!inner.includes("\\")) {
        model = inner;
      } else {
        try {
          const parsed: unknown = JSON.parse(text.slice(pos, valEnd));
          if (typeof parsed === "string") model = parsed;
        } catch {
          // ignore invalid escape in model value
        }
      }
      pos = valEnd;
    } else if (isStreamKey && stream === undefined) {
      if (text.startsWith("true", pos) && isJsonDelimiter(text, pos + 4)) {
        stream = true;
        pos += 4;
      } else if (text.startsWith("false", pos) && isJsonDelimiter(text, pos + 5)) {
        stream = false;
        pos += 5;
      } else {
        const valEnd = skipValue(text, pos);
        if (valEnd < 0) break;
        pos = valEnd;
      }
    } else {
      const valEnd = skipValue(text, pos);
      if (valEnd < 0) break;
      pos = valEnd;
    }

    if (model !== undefined && stream !== undefined && hasThinkingFields) break;

    pos = skipWhitespace(text, pos);
    if (pos >= text.length || text.charCodeAt(pos) !== 44) break;
    pos = skipWhitespace(text, pos + 1);
  }

  return model
    ? { model, stream: stream ?? false, hasThinkingFields }
    : { stream: stream ?? false, hasThinkingFields };
}
