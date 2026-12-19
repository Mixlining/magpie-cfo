export interface ChatMeta {
  model?: string;
  stream: boolean;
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
    return { stream: false };
  }

  let text: string;
  if (typeof body === "string") {
    text = body;
  } else if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    if (body.byteLength === 0) return { stream: false };
    text = utf8Decoder.decode(body);
  } else {
    return { stream: false };
  }

  let pos = skipWhitespace(text, 0);
  if (pos >= text.length || text.charCodeAt(pos) !== 123) {
    return { stream: false };
  }
  pos = skipWhitespace(text, pos + 1);
  if (pos < text.length && text.charCodeAt(pos) === 125) {
    return { stream: false };
  }

  let model: string | undefined;
  let stream: boolean | undefined;

  while (pos < text.length && text.charCodeAt(pos) === 34) {
    const keyEnd = scanStringEnd(text, pos);
    if (keyEnd < 0) break;
    const keyLen = keyEnd - pos - 2;
    const isModelKey = keyLen === 5 && text.startsWith('"model"', pos);
    const isStreamKey = keyLen === 6 && text.startsWith('"stream"', pos);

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

    if (model !== undefined && stream !== undefined) break;

    pos = skipWhitespace(text, pos);
    if (pos >= text.length || text.charCodeAt(pos) !== 44) break;
    pos = skipWhitespace(text, pos + 1);
  }

  return model ? { model, stream: stream ?? false } : { stream: stream ?? false };
}
