import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { MAGPIE_SESSION_HEADER, PROD_BASE_URL, PROVIDER_ID } from "../src/constants.ts";
import { exchangeAuthorizationCode, toAuthRecord } from "../src/oauth.ts";
import { resolvePluginOptions } from "../src/options.ts";
import {
  buildAuthorizeUrl,
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
  parseCodeInput,
} from "../src/pkce.ts";
import { CodeFreeAuthPlugin } from "../src/plugin.ts";
import type { CodeFreeOAuthAuth, FetchLike, MagpieModel } from "../src/types.ts";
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

async function readSse(res: Response): Promise<{
  dataLines: number;
  sawDone: boolean;
  reasoningLen: number;
  contentLen: number;
}> {
  const sseText = await res.text();
  let dataLines = 0;
  let sawDone = false;
  let reasoningLen = 0;
  let contentLen = 0;
  for (const line of sseText.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    dataLines += 1;
    const raw = line.slice(5).trim();
    if (!raw) continue;
    if (raw === "[DONE]") {
      sawDone = true;
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as {
        choices?: Array<{
          delta?: { reasoning_content?: string; reasoning?: string; content?: string };
        }>;
      };
      const delta = parsed.choices?.[0]?.delta;
      if (typeof delta?.reasoning_content === "string")
        reasoningLen += delta.reasoning_content.length;
      else if (typeof delta?.reasoning === "string") reasoningLen += delta.reasoning.length;
      if (typeof delta?.content === "string") contentLen += delta.content.length;
    } catch {
      // ignore non-JSON SSE frames
    }
  }
  return { dataLines, sawDone, reasoningLen, contentLen };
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

  console.log(
    `\n[2/6] Fetching models list from upstream (clientVersion=${options.clientVersion})...`,
  );
  const models = (await hooks.provider.models({ id: PROVIDER_ID, models: {} }, { auth })) as Record<
    string,
    MagpieModel
  >;
  const modelIds = Object.keys(models);
  if (modelIds.length === 0) throw new Error("Models endpoint returned 0 models");
  console.log(`  ✓ Discovered ${modelIds.length} models:`);
  for (const id of modelIds) {
    const m = models[id];
    const variantKeys = Object.keys(m?.variants ?? {});
    console.log(
      `    - ${id}: reasoning=${String(m?.capabilities.reasoning)}, variants=[${variantKeys.join(", ")}]`,
    );
  }

  const loader = await hooks.auth.loader(async () => auth);
  const fetcher = loader.fetch as FetchLike | undefined;
  if (!fetcher) throw new Error("auth.loader() did not return a custom fetch");

  const switchableModel = modelIds.find((id) => {
    const v = Object.keys(models[id]?.variants ?? {});
    return models[id]?.capabilities.reasoning && v.includes("none") && v.length > 2;
  });
  const fixedModel = modelIds.find((id) => {
    const v = Object.keys(models[id]?.variants ?? {});
    return models[id]?.capabilities.reasoning && !v.includes("none") && v.length > 0;
  });
  const unsupportedEffortFor = (id: string): string => {
    const v = Object.keys(models[id]?.variants ?? {});
    return ["medium", "high", "xhigh", "max"].find((lvl) => !v.includes(lvl)) ?? "bogus";
  };

  const chatModel = switchableModel ?? fixedModel ?? modelIds[0] ?? "";
  const badEffort = unsupportedEffortFor(chatModel);
  console.log(
    `\n[3/6] Streaming SSE with unsupported effort (${chatModel}, reasoning_effort="${badEffort}")...`,
  );
  const res = await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { [MAGPIE_SESSION_HEADER]: `smoke-${Date.now()}` },
    body: JSON.stringify({
      model: chatModel,
      stream: true,
      max_tokens: 128,
      reasoning_effort: badEffort,
      messages: [{ role: "user", content: "Reply with OK only." }],
    }),
  });
  const ct = res.headers.get("content-type") ?? "";
  if (!res.ok) {
    throw new Error(
      `Streaming chat failed (HTTP ${res.status}): ${await res.text().catch(() => "")}`,
    );
  }
  const sse = await readSse(res);
  if (!ct.toLowerCase().includes("text/event-stream") || sse.dataLines === 0) {
    throw new Error(`Unexpected SSE response: content-type="${ct}", data lines=${sse.dataLines}`);
  }
  console.log(
    `  ✓ HTTP ${res.status}, content-type="${ct}", data lines=${sse.dataLines}, [DONE]=${sse.sawDone}`,
  );

  console.log(
    "\n[4/6] Verifying switchable disable ('none') and non-switchable local 400 reject...",
  );
  if (switchableModel) {
    const offRes = await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: switchableModel,
        stream: true,
        max_tokens: 64,
        reasoning_effort: "none",
        messages: [{ role: "user", content: "What is 17 * 23? Reply number only." }],
      }),
    });
    if (!offRes.ok) {
      throw new Error(
        `Switchable disable failed (HTTP ${offRes.status}): ${await offRes.text().catch(() => "")}`,
      );
    }
    const offSse = await readSse(offRes);
    if (offSse.reasoningLen !== 0) {
      throw new Error(
        `Expected 0 reasoning chars for ${switchableModel} with none, got ${offSse.reasoningLen}`,
      );
    }
    console.log(
      `  ✓ ${switchableModel} reasoning_effort="none" -> HTTP 200, reasoningLen=0, contentLen=${offSse.contentLen}`,
    );
  } else {
    console.log("  - No switchable reasoning model available; skipped disable check.");
  }

  if (fixedModel) {
    const rejRes = await fetcher(`${PROD_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: fixedModel,
        stream: true,
        reasoning_effort: "none",
        messages: [{ role: "user", content: "Reply OK." }],
      }),
    });
    if (rejRes.status !== 400) {
      throw new Error(`Expected local HTTP 400 for ${fixedModel} with none, got ${rejRes.status}`);
    }
    const errBody = (await rejRes.json()) as { error?: { type?: string; message?: string } };
    if (errBody.error?.type !== "invalid_request_error") {
      throw new Error(`Expected invalid_request_error, got ${JSON.stringify(errBody)}`);
    }
    console.log(
      `  ✓ ${fixedModel} reasoning_effort="none" -> local HTTP 400 (${errBody.error.message})`,
    );
  } else {
    console.log("  - No non-switchable reasoning model available; skipped reject check.");
  }

  console.log("\n[5/6] Cold-start lazy /models fetch + effort auto-correction...");
  const coldHooks = await CodeFreeAuthPlugin({ client }, options);
  const coldLoader = await coldHooks.auth.loader(async () => auth);
  const coldFetch = coldLoader.fetch as FetchLike | undefined;
  if (!coldFetch) throw new Error("cold auth.loader() did not return fetch");
  const coldRes = await coldFetch(`${PROD_BASE_URL}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      model: chatModel,
      stream: true,
      max_tokens: 64,
      reasoning_effort: badEffort,
      messages: [{ role: "user", content: "Reply OK only." }],
    }),
  });
  if (!coldRes.ok) {
    throw new Error(
      `Cold-start chat failed (HTTP ${coldRes.status}): ${await coldRes.text().catch(() => "")}`,
    );
  }
  await coldRes.text();
  console.log(`  ✓ Cold-start (${chatModel}, reasoning_effort="${badEffort}") -> HTTP 200`);

  console.log("\n[6/6] Testing token refresh (refresh_x_cf_token) + post-refresh models check...");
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
    `\n✓ All 6 live smoke checks passed (${authFile ? `auth updated at ${authFile}` : "credentials kept in memory only"}).`,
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
