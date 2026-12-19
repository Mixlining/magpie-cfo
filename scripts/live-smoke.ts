import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { MAGPIE_SESSION_HEADER, PROD_BASE_URL, PROVIDER_ID } from "../src/constants.ts";
import { createCodeFreeFetch } from "../src/fetch.ts";
import { createAuthRefresher, exchangeAuthorizationCode, toAuthRecord } from "../src/oauth.ts";
import { resolvePluginOptions } from "../src/options.ts";
import {
  buildAuthorizeUrl,
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
  parseCodeInput,
} from "../src/pkce.ts";
import { CodeFreeAuthPlugin } from "../src/plugin.ts";
import type { CodeFreeOAuthAuth } from "../src/types.ts";
import { isOAuthAuth } from "../src/types.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface EphemeralPkceState {
  verifier: string;
  createdAt: string;
}

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
}

function assertOutsideRepo(filePath: string): string {
  const abs = resolve(filePath);
  const rel = relative(repoRoot, abs);
  if (!rel || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new Error(`Refusing to store credentials inside the repository: ${abs}`);
  }
  return abs;
}

function maskUserId(userId: string): string {
  return userId.length <= 4 ? "****" : `${userId.slice(0, 2)}***${userId.slice(-2)}`;
}

function saveAuthFile(path: string, auth: CodeFreeOAuthAuth): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(auth, null, 2), { encoding: "utf8", mode: 0o600 });
}

function createAuthUrl(): { url: string; verifier: string } {
  const verifier = generateCodeVerifier();
  const { state } = generateState();
  return {
    verifier,
    url: buildAuthorizeUrl({ state, codeChallenge: generateCodeChallenge(verifier) }),
  };
}

async function runSmoke(initialAuth: CodeFreeOAuthAuth, authFile?: string): Promise<void> {
  const options = resolvePluginOptions();
  let auth = initialAuth;
  const persist = async (next: CodeFreeOAuthAuth) => {
    auth = { ...next };
    if (authFile) saveAuthFile(authFile, auth);
  };

  const client = { auth: { set: async ({ body }: { body: CodeFreeOAuthAuth }) => persist(body) } };
  const hooks = await CodeFreeAuthPlugin({ client }, options);

  console.log("\n[2/4] Fetching models list from upstream...");
  const models = (await hooks.provider.models({ id: PROVIDER_ID, models: {} }, { auth })) as Record<
    string,
    unknown
  >;
  const modelIds = Object.keys(models);
  if (modelIds.length === 0) throw new Error("Models endpoint returned 0 models");
  console.log(`  ✓ Discovered ${modelIds.length} models: ${modelIds.join(", ")}`);

  const model = modelIds[0] ?? "";
  console.log(`\n[3/4] Streaming SSE chat completion (${model}, stream: true)...`);
  const fetcher = createCodeFreeFetch({
    getAuth: async () => auth,
    options,
    refresher: createAuthRefresher({
      getAuth: async () => auth,
      client,
      userAgent: options.userAgent,
    }),
  });
  const res = await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { [MAGPIE_SESSION_HEADER]: `smoke-${Date.now()}` },
    body: JSON.stringify({
      model,
      stream: true,
      max_tokens: 32,
      messages: [{ role: "user", content: "Reply with OK only." }],
    }),
  });
  const ct = res.headers.get("content-type") ?? "";
  if (!res.ok) {
    throw new Error(
      `Streaming chat failed (HTTP ${res.status}): ${await res.text().catch(() => "")}`,
    );
  }
  const sseText = await res.text();
  const dataLines = sseText.split(/\r?\n/).filter((l) => l.startsWith("data:")).length;
  const sawDone = sseText.includes("[DONE]");
  if (!ct.toLowerCase().includes("text/event-stream") || dataLines === 0) {
    throw new Error(`Unexpected SSE response: content-type="${ct}", data lines=${dataLines}`);
  }
  console.log(
    `  ✓ HTTP ${res.status}, content-type="${ct}", data lines=${dataLines}, [DONE]=${sawDone}`,
  );

  console.log("\n[4/4] Testing token refresh (refresh_x_cf_token) + post-refresh models check...");
  const prevAccess = auth.access;
  const refreshed = await hooks.auth.refresh(auth);
  await persist(refreshed);
  const newTtlSec = Math.round((refreshed.expires - Date.now()) / 1000);
  console.log(
    `  ✓ Refresh succeeded (rotated=${refreshed.access !== prevAccess}, new TTL ≈ ${newTtlSec}s)`,
  );

  const modelsAfter = (await hooks.provider.models(
    { id: PROVIDER_ID, models: {} },
    { auth },
  )) as Record<string, unknown>;
  if (Object.keys(modelsAfter).length === 0) {
    throw new Error("Post-refresh models check returned 0 models");
  }
  console.log(
    `  ✓ Post-refresh models check succeeded (${Object.keys(modelsAfter).length} models)`,
  );
  console.log(
    `\n✓ All 4 live smoke checks passed (${authFile ? `auth updated at ${authFile}` : "credentials kept in memory only"}).`,
  );
}

async function loginWithCode(
  rawCode: string,
  verifier: string,
  authFile?: string,
): Promise<CodeFreeOAuthAuth> {
  console.log("\n[1/4] Exchanging authorization code...");
  const parsed = await exchangeAuthorizationCode({
    code: parseCodeInput(rawCode),
    codeVerifier: verifier,
  });
  const auth = toAuthRecord(parsed, Date.now());
  if (authFile) saveAuthFile(authFile, auth);
  console.log(
    `  ✓ Signed in as ${maskUserId(auth.userId)} (access TTL ≈ ${Math.round((auth.expires - Date.now()) / 1000)}s)`,
  );
  return auth;
}

async function main(): Promise<void> {
  const rawAuthFile = getArg("--auth-file");
  const authFile = rawAuthFile ? assertOutsideRepo(rawAuthFile) : undefined;
  const stateFile = getArg("--state-file");

  if (process.argv.includes("--start")) {
    if (!stateFile) throw new Error("--start requires --state-file <path>");
    const { url, verifier } = createAuthUrl();
    const payload: EphemeralPkceState = { verifier, createdAt: new Date().toISOString() };
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    console.log("Open this URL in your browser to sign in to CodeFree:");
    console.log(url);
    return;
  }

  if (process.argv.includes("--finish")) {
    if (!stateFile) throw new Error("--finish requires --state-file <path>");
    const code = getArg("--code");
    if (!code) throw new Error("--finish requires --code <code-or-redirect-url>");
    let pkce: EphemeralPkceState;
    try {
      pkce = JSON.parse(readFileSync(stateFile, "utf8")) as EphemeralPkceState;
    } finally {
      try {
        unlinkSync(stateFile);
      } catch {
        // ignore if already removed
      }
    }
    const auth = await loginWithCode(code, pkce.verifier, authFile);
    await runSmoke(auth, authFile);
    return;
  }

  if (authFile && existsSync(authFile)) {
    const saved = JSON.parse(readFileSync(authFile, "utf8")) as unknown;
    if (isOAuthAuth(saved) && saved.refresh) {
      console.log(`\n[1/4] Reusing saved auth from ${authFile} (${maskUserId(saved.userId)})`);
      await runSmoke(saved, authFile);
      return;
    }
  }

  const { url, verifier } = createAuthUrl();
  console.log("Open this URL in any browser to sign in to CodeFree:");
  console.log(`\n${url}\n`);
  console.log(
    "After sign-in, the browser redirects to http://127.0.0.1:... (page load failure is normal).",
  );
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const rawCode = await rl.question("Paste the 'code' value or full redirect URL: ");
    const auth = await loginWithCode(rawCode, verifier, authFile);
    await runSmoke(auth, authFile);
  } finally {
    rl.close();
  }
}

void main().catch((err) => {
  console.error(`✗ live smoke failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
