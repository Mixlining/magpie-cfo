import {
  DEFAULT_INPUT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  MODELS_TIMEOUT_MS,
  PROD_BASE_URL,
  PROVIDER_ID,
} from "./constants.ts";
import { buildModelsHeaders } from "./headers.ts";
import type { AuthRefresher } from "./oauth.ts";
import { resolveAuthUserId } from "./oauth.ts";
import { buildModelsPath } from "./options.ts";
import type { ModelThinkingConfig } from "./thinking.ts";
import { buildModelReasoning, parseUpstreamThinking } from "./thinking.ts";
import type { CodeFreeOAuthAuth, FetchLike, MagpieModel, ResolvedPluginOptions } from "./types.ts";
import { CodeFreeAuthError, isRecord } from "./types.ts";

export interface UpstreamModelsResult {
  models: Record<string, MagpieModel>;
  thinkingByModel: Map<string, ModelThinkingConfig | undefined>;
}

function positiveIntOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

export function mapUpstreamModelsWithMeta(payload: unknown): UpstreamModelsResult {
  if (!isRecord(payload)) {
    throw new Error("Upstream models response must be a JSON object");
  }
  if (payload.optResult !== 0) {
    const msg =
      typeof payload.msg === "string" && payload.msg.trim()
        ? payload.msg.trim()
        : `optResult=${String(payload.optResult)}`;
    throw new Error(`Upstream models request failed: ${msg}`);
  }
  if (!Array.isArray(payload.data)) {
    throw new Error("Upstream models response missing data array");
  }

  const models: Record<string, MagpieModel> = {};
  const thinkingByModel = new Map<string, ModelThinkingConfig | undefined>();

  for (const item of payload.data) {
    if (!isRecord(item)) {
      throw new Error("Upstream model entry must be an object");
    }
    const modelName = typeof item.modelName === "string" ? item.modelName.trim() : "";
    if (!modelName) {
      throw new Error("Upstream model entry missing valid modelName");
    }
    const displayName =
      typeof item.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : modelName;
    const input = positiveIntOr(item.maxTokens, DEFAULT_INPUT_LIMIT);
    const output = positiveIntOr(item.maxOutputTokens, DEFAULT_OUTPUT_LIMIT);
    const context = positiveIntOr(item.maxTotalTokens, input + output);
    const isMultimodal = item.modelType === "multimodal";
    const thinking = parseUpstreamThinking(item.thinking);
    const { reasoning, variants } = buildModelReasoning(thinking);

    thinkingByModel.set(modelName, thinking);
    models[modelName] = {
      id: modelName,
      providerID: PROVIDER_ID,
      name: displayName,
      api: { id: modelName, url: PROD_BASE_URL, npm: "@ai-sdk/openai-compatible" },
      status: "active",
      headers: {},
      options: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context, input, output },
      capabilities: {
        temperature: true,
        reasoning,
        toolcall: true,
        attachment: isMultimodal,
        input: { text: true, image: isMultimodal, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        interleaved: { field: "reasoning_content" },
      },
      release_date: "",
      variants,
    };
  }

  return { models, thinkingByModel };
}

export function mapUpstreamModels(payload: unknown): Record<string, MagpieModel> {
  return mapUpstreamModelsWithMeta(payload).models;
}

export async function fetchCodeFreeModelsWithMeta(params: {
  options: ResolvedPluginOptions;
  refresher: AuthRefresher;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
  randomUUID?: () => string;
}): Promise<UpstreamModelsResult & { auth: CodeFreeOAuthAuth }> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(params.timeoutMs ?? MODELS_TIMEOUT_MS);
  const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
  const url = `${PROD_BASE_URL}${buildModelsPath(params.options.clientVersion)}`;

  const sendGet = (token: string, userId: string): Promise<Response> =>
    fetchImpl(url, {
      method: "GET",
      headers: buildModelsHeaders({
        token,
        userId,
        userAgent: params.options.userAgent,
        now: params.now,
        randomUUID: params.randomUUID,
      }),
      signal,
    });

  let current = await params.refresher.ensureValidAuth({ force: false, signal });
  let response = await sendGet(current.access, resolveAuthUserId(current));

  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    try {
      current = await params.refresher.ensureValidAuth({
        force: true,
        failedAccessToken: current.access,
        signal,
      });
    } catch (err) {
      if (err instanceof CodeFreeAuthError && err.signIn === "expired") {
        throw err;
      }
      throw new CodeFreeAuthError("CodeFree models request unauthorized (HTTP 401)", {
        status: 401,
        cause: err,
      });
    }

    response = await sendGet(current.access, resolveAuthUserId(current));
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      throw new CodeFreeAuthError("CodeFree models endpoint rejected refreshed token (HTTP 401)", {
        status: 401,
      });
    }
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`CodeFree models request failed (HTTP ${response.status}): ${body}`);
  }

  const mapped = mapUpstreamModelsWithMeta((await response.json()) as unknown);
  return { ...mapped, auth: current };
}

export async function fetchCodeFreeModels(params: {
  options: ResolvedPluginOptions;
  refresher: AuthRefresher;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
  randomUUID?: () => string;
}): Promise<Record<string, MagpieModel>> {
  return (await fetchCodeFreeModelsWithMeta(params)).models;
}
