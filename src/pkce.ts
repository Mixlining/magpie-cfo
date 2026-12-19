import { createHash, randomBytes } from "node:crypto";
import {
  OAUTH_AUTHORIZE_PATH,
  OAUTH_REDIRECT_URI,
  PKCE_ALPHABET,
  PROD_BASE_URL,
  PROD_CLIENT_ID,
} from "./constants.ts";

const PORT_MIN = 10_000;
const PORT_SPAN = 50_001; // 10000..60000 inclusive

function randomPort(rng: (size: number) => Uint8Array): number {
  const bytes = rng(4);
  const value =
    (((bytes[0] ?? 0) << 24) |
      ((bytes[1] ?? 0) << 16) |
      ((bytes[2] ?? 0) << 8) |
      (bytes[3] ?? 0)) >>>
    0;
  return PORT_MIN + (value % PORT_SPAN);
}

function randomCode4(rng: (size: number) => Uint8Array): string {
  const bytes = rng(2);
  const value = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
  return String(1000 + (value % 9000));
}

export function generateCodeVerifier(rng: (size: number) => Uint8Array = randomBytes): string {
  const bytes = rng(64);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += PKCE_ALPHABET.charAt((bytes[i] ?? 0) % PKCE_ALPHABET.length);
  }
  return out;
}

export function generateCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function generateState(deps?: {
  port?: number;
  randomCode?: string;
  randomBytesFn?: (size: number) => Uint8Array;
}): { state: string; callbackUrl: string; port: number; randomCode: string } {
  const rng = deps?.randomBytesFn ?? randomBytes;
  const port = deps?.port ?? randomPort(rng);
  const randomCode = deps?.randomCode ?? randomCode4(rng);
  const callbackUrl = `http://127.0.0.1:${port}/oauth2callback?from=codefree-o&randomCode=${randomCode}`;
  // MUST be standard base64 (not base64url): SRDCloud decodes and validates the URL format.
  const state = Buffer.from(callbackUrl, "utf8").toString("base64");
  return { state, callbackUrl, port, randomCode };
}

export function buildAuthorizeUrl(params: { state: string; codeChallenge: string }): string {
  const query = new URLSearchParams({
    client_id: PROD_CLIENT_ID,
    redirect_uri: OAUTH_REDIRECT_URI,
    response_type: "code",
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${PROD_BASE_URL}${OAUTH_AUTHORIZE_PATH}?${query.toString()}`;
}

export function parseCodeInput(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Authorization code is empty");
  }

  let searchParams: URLSearchParams | null = null;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Invalid redirect URL");
    }
    searchParams = parsed.searchParams;
  } else if (trimmed.startsWith("?") || /(?:^|&)(?:code|error)=/.test(trimmed)) {
    searchParams = new URLSearchParams(trimmed);
  }

  if (searchParams) {
    const code = searchParams.get("code")?.trim() ?? "";
    if (code) {
      if (/\s/.test(code)) {
        throw new Error("Authorization code contains unexpected whitespace");
      }
      return code;
    }
    const err = searchParams.get("error")?.trim();
    if (err) {
      const desc = searchParams.get("error_description")?.trim();
      throw new Error(desc ? `OAuth error: ${err} (${desc})` : `OAuth error: ${err}`);
    }
    throw new Error("Redirect URL does not contain a 'code' parameter");
  }

  if (/\s/.test(trimmed)) {
    throw new Error("Authorization code contains unexpected whitespace");
  }
  return trimmed;
}
