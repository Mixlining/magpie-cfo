import {
  INTERNAL_SESSION_HEADER,
  PROD_BASE_URL,
  PROVIDER_ID,
  PROVIDER_NAME,
  REFRESH_LEAD_MS,
} from "./constants.ts";
import { createCodeFreeFetch } from "./fetch.ts";
import { fetchCodeFreeModelsWithMeta } from "./models.ts";
import {
  createAuthRefresher,
  exchangeAuthorizationCode,
  refreshAuthRecord,
  resolveAuthUserId,
  toAuthRecord,
} from "./oauth.ts";
import { resolvePluginOptions } from "./options.ts";
import {
  buildAuthorizeUrl,
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
  parseCodeInput,
} from "./pkce.ts";
import { createModelThinkingCache, makeThinkingCacheKey } from "./thinking.ts";
import type { CodeFreeOAuthAuth, PluginInputLike } from "./types.ts";
import { CodeFreeAuthError, isOAuthAuth } from "./types.ts";

const LOGIN_INSTRUCTIONS =
  "Open the authorization URL above in any browser and complete CodeFree sign-in. " +
  "When the browser redirects to http://127.0.0.1:... (it is normal if the page fails to load), " +
  "copy the 'code' parameter value or the full redirect URL from the address bar and paste it here.";

export async function CodeFreeAuthPlugin(input: PluginInputLike, rawOptions?: unknown) {
  const options = resolvePluginOptions(rawOptions);
  const thinkingCache = createModelThinkingCache();

  return {
    async config(cfg: {
      provider?: Record<
        string,
        {
          id?: string;
          name?: string;
          npm?: string;
          api?: string;
          options?: Record<string, unknown>;
          models?: Record<string, unknown>;
        }
      >;
    }): Promise<void> {
      const providers = cfg.provider ?? {};
      cfg.provider = providers;
      const existing = providers[PROVIDER_ID];
      providers[PROVIDER_ID] = {
        id: PROVIDER_ID,
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: PROD_BASE_URL,
        options: { ...existing?.options, baseURL: PROD_BASE_URL },
        models: existing?.models ?? {},
      };
    },

    async "chat.headers"(
      hookInput: { sessionID?: string; provider?: { info?: { id?: string } } },
      output: { headers: Record<string, string> },
    ): Promise<void> {
      if (hookInput?.provider?.info?.id !== PROVIDER_ID) {
        return;
      }
      // Always write this internal marker (even empty) to prevent spoofing from direct callers.
      output.headers[INTERNAL_SESSION_HEADER] =
        typeof hookInput.sessionID === "string" ? hookInput.sessionID.trim() : "";
    },

    provider: {
      id: PROVIDER_ID,
      async models(
        provider: { id: string; models: Record<string, unknown> },
        ctx: { auth?: unknown; signal?: AbortSignal },
      ): Promise<Record<string, unknown>> {
        if (!isOAuthAuth(ctx?.auth)) {
          return provider.models;
        }
        const auth = ctx.auth;
        const refresher = createAuthRefresher({
          getAuth: async () => auth,
          client: input.client,
          userAgent: options.userAgent,
        });
        try {
          const result = await fetchCodeFreeModelsWithMeta({
            options,
            refresher,
            signal: ctx.signal,
          });
          thinkingCache.set(
            makeThinkingCacheKey(resolveAuthUserId(result.auth), options.clientVersion),
            result.thinkingByModel,
          );
          return result.models;
        } catch (err) {
          if (err instanceof CodeFreeAuthError && err.signIn === "expired") {
            throw err;
          }
          // Return the exact previous object reference so Magpie marks fellBack=true cleanly.
          return provider.models;
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      refreshLead: REFRESH_LEAD_MS,
      rotating: true,

      async refresh(auth: unknown): Promise<CodeFreeOAuthAuth> {
        if (!isOAuthAuth(auth) || !auth.refresh) {
          throw new CodeFreeAuthError("Missing CodeFree OAuth refresh token", {
            signIn: "expired",
          });
        }
        return refreshAuthRecord(auth, { userAgent: options.userAgent });
      },

      methods: [
        {
          type: "oauth" as const,
          label: "CodeFree OAuth (Manual Code)",
          labels: {
            zh: "CodeFree OAuth 登录（手动粘贴授权码）",
            "zh-TW": "CodeFree OAuth 登入（手動貼上授權碼）",
          },
          async authorize() {
            const verifier = generateCodeVerifier();
            const { state } = generateState();
            const url = buildAuthorizeUrl({
              state,
              codeChallenge: generateCodeChallenge(verifier),
            });

            return {
              url,
              instructions: LOGIN_INSTRUCTIONS,
              method: "code" as const,
              // opened: true prevents Magpie CLI/GUI/Web from attempting to launch a browser.
              opened: true,
              async callback(
                rawInput: string,
              ): Promise<
                | ({ type: "success" } & Omit<CodeFreeOAuthAuth, "type">)
                | { type: "failed"; error: string }
              > {
                try {
                  const pt = await exchangeAuthorizationCode(
                    { code: parseCodeInput(rawInput), codeVerifier: verifier },
                    { userAgent: options.userAgent },
                  );
                  return { ...toAuthRecord(pt, Date.now()), type: "success" };
                } catch (err) {
                  return {
                    type: "failed",
                    error: err instanceof Error ? err.message : String(err),
                  };
                }
              },
            };
          },
        },
      ],

      async loader(getAuth: () => Promise<unknown>) {
        const initial = await getAuth();
        if (!isOAuthAuth(initial)) {
          return {};
        }
        const refresher = createAuthRefresher({
          getAuth,
          client: input.client,
          userAgent: options.userAgent,
        });
        const customFetch = createCodeFreeFetch({
          getAuth,
          client: input.client,
          options,
          refresher,
          thinkingCache,
        });
        return { apiKey: "", baseURL: PROD_BASE_URL, fetch: customFetch };
      },
    },
  };
}
