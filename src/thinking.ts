import {
  MODELS_CACHE_FAILURE_COOLDOWN_MS,
  MODELS_CACHE_TTL_MS,
  MODELS_UNKNOWN_RECHECK_COOLDOWN_MS,
} from "./constants.ts";
import type { CodeFreeOAuthAuth } from "./types.ts";
import { CodeFreeAuthError, isRecord } from "./types.ts";

export interface ModelThinkingConfig {
  readonly switchable: boolean;
  readonly efforts: readonly string[];
  readonly defaultEffort: string | null | undefined;
}

export type ThinkingBodyResult =
  | { readonly action: "passthrough" }
  | { readonly action: "rewrite"; readonly body: string }
  | { readonly action: "reject"; readonly message: string };

export interface ResolvedModelThinking {
  readonly known: boolean;
  readonly thinking: ModelThinkingConfig | undefined;
  readonly auth?: CodeFreeOAuthAuth;
}

export interface ModelThinkingLoadResult {
  readonly thinkingByModel: Map<string, ModelThinkingConfig | undefined>;
  readonly auth: CodeFreeOAuthAuth;
}

export interface ModelThinkingCache {
  set: (key: string, models: Map<string, ModelThinkingConfig | undefined>, nowMs?: number) => void;
  resolve: (params: {
    key: string;
    model: string;
    load: () => Promise<ModelThinkingLoadResult>;
  }) => Promise<ResolvedModelThinking>;
}

export const EFFORT_SCALE = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

const EFFORT_INDEX = new Map<string, number>(EFFORT_SCALE.map((name, idx) => [name, idx]));

const EFFORT_ALIASES: Record<string, string> = {
  extra_high: "xhigh",
  "extra-high": "xhigh",
  maximum: "max",
  med: "medium",
};

const DISABLE_WORDS = new Set(["none", "off", "disabled"]);

const utf8Decoder = new TextDecoder("utf-8");

function normalizeEffortToken(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return EFFORT_ALIASES[lower] ?? lower;
}

function canonicalizeUpstreamEffort(raw: string): string {
  const trimmed = raw.trim();
  const normalized = normalizeEffortToken(trimmed);
  return EFFORT_INDEX.has(normalized) ? normalized : trimmed;
}

export function makeThinkingCacheKey(userId: string, clientVersion: string): string {
  return `${userId}:${clientVersion}`;
}

export function parseUpstreamThinking(raw: unknown): ModelThinkingConfig | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }

  const switchable = raw.switchable === true;
  const seen = new Set<string>();
  const collected: Array<{ value: string; order: number; pos: number }> = [];

  if (Array.isArray(raw.efforts)) {
    for (let i = 0; i < raw.efforts.length; i += 1) {
      const item = raw.efforts[i];
      if (!isRecord(item) || typeof item.value !== "string") {
        continue;
      }
      const trimmed = item.value.trim();
      if (!trimmed) {
        continue;
      }
      const lower = trimmed.toLowerCase();
      if (DISABLE_WORDS.has(lower)) {
        continue;
      }
      const value = canonicalizeUpstreamEffort(trimmed);
      const dedupeKey = value.toLowerCase();
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      const order = EFFORT_INDEX.get(dedupeKey) ?? EFFORT_SCALE.length;
      collected.push({ value, order, pos: i });
    }
  }

  collected.sort((a, b) => a.order - b.order || a.pos - b.pos);
  const efforts = collected.map((entry) => entry.value);

  let defaultEffort: string | null | undefined;
  if (raw.defaultEffort === null) {
    defaultEffort = null;
  } else if (typeof raw.defaultEffort === "string") {
    const trimmed = raw.defaultEffort.trim();
    defaultEffort = trimmed ? canonicalizeUpstreamEffort(trimmed) : undefined;
  } else {
    defaultEffort = undefined;
  }

  return { switchable, efforts, defaultEffort };
}

export function buildModelReasoning(thinking: ModelThinkingConfig | undefined): {
  reasoning: boolean;
  variants: Record<string, { reasoningEffort: string }>;
} {
  if (!thinking || (!thinking.switchable && thinking.efforts.length === 0)) {
    return { reasoning: false, variants: {} };
  }

  if (thinking.switchable && thinking.efforts.length === 0) {
    return {
      reasoning: true,
      variants: {
        none: { reasoningEffort: "none" },
        high: { reasoningEffort: "high" },
      },
    };
  }

  const levels = thinking.switchable ? ["none", ...thinking.efforts] : [...thinking.efforts];
  const variants: Record<string, { reasoningEffort: string }> = {};
  for (const level of levels) {
    variants[level] = { reasoningEffort: level };
  }
  return { reasoning: true, variants };
}

export function fitThinkingEffort(rawEffort: string, supportedEfforts: readonly string[]): string {
  const highest = supportedEfforts[supportedEfforts.length - 1];
  if (!highest) {
    return rawEffort;
  }

  const normalized = normalizeEffortToken(rawEffort);
  if (!normalized) {
    return highest;
  }

  for (const supported of supportedEfforts) {
    if (supported.toLowerCase() === normalized) {
      return supported;
    }
  }

  const wantIdx = EFFORT_INDEX.get(normalized);
  if (wantIdx === undefined) {
    return highest;
  }

  let best: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestIdx = -1;

  for (const supported of supportedEfforts) {
    const sIdx = EFFORT_INDEX.get(supported.toLowerCase());
    if (sIdx === undefined) {
      continue;
    }
    const dist = Math.abs(sIdx - wantIdx);
    // Round up on ties so e.g. medium between low/high resolves to high.
    if (dist < bestDist || (dist === bestDist && sIdx > bestIdx)) {
      best = supported;
      bestDist = dist;
      bestIdx = sIdx;
    }
  }

  return best ?? highest;
}

function decodeBodyText(body: string | Uint8Array | ArrayBuffer | null | undefined): string | null {
  if (body == null) {
    return null;
  }
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    if (body.byteLength === 0) {
      return null;
    }
    return utf8Decoder.decode(body);
  }
  return null;
}

function parseJsonBody(
  body: string | Uint8Array | ArrayBuffer | null | undefined,
): Record<string, unknown> | null {
  const text = decodeBodyText(body);
  if (!text) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

type ThinkingIntent =
  | { readonly mode: "disable" }
  | { readonly mode: "enable"; readonly effortRaw: unknown }
  | { readonly mode: "unspecified" };

function isDisableWord(value: unknown): boolean {
  return typeof value === "string" && DISABLE_WORDS.has(value.trim().toLowerCase());
}

function extractThinkingIntent(
  obj: Record<string, unknown>,
  existingCtk: Record<string, unknown> | undefined,
): ThinkingIntent {
  const reasoningObj = isRecord(obj.reasoning) ? obj.reasoning : undefined;
  const thinkingObj = isRecord(obj.thinking) ? obj.thinking : undefined;

  // 1. Top-level reasoning_effort or reasoning.effort
  if ("reasoning_effort" in obj && obj.reasoning_effort !== undefined) {
    return isDisableWord(obj.reasoning_effort)
      ? { mode: "disable" }
      : { mode: "enable", effortRaw: obj.reasoning_effort };
  }
  if (reasoningObj && "effort" in reasoningObj && reasoningObj.effort !== undefined) {
    return isDisableWord(reasoningObj.effort)
      ? { mode: "disable" }
      : { mode: "enable", effortRaw: reasoningObj.effort };
  }

  // 2. Explicit disable switches
  if (
    existingCtk?.enable_thinking === false ||
    obj.enable_thinking === false ||
    thinkingObj?.type === "disabled" ||
    reasoningObj?.enabled === false
  ) {
    return { mode: "disable" };
  }

  // 3. chat_template_kwargs.reasoning_effort
  if (
    existingCtk &&
    "reasoning_effort" in existingCtk &&
    existingCtk.reasoning_effort !== undefined
  ) {
    return isDisableWord(existingCtk.reasoning_effort)
      ? { mode: "disable" }
      : { mode: "enable", effortRaw: existingCtk.reasoning_effort };
  }

  // 4. Explicit enable switches without effort
  if (
    existingCtk?.enable_thinking === true ||
    obj.enable_thinking === true ||
    thinkingObj?.type === "enabled" ||
    thinkingObj?.type === "adaptive" ||
    reasoningObj?.enabled === true
  ) {
    return { mode: "enable", effortRaw: undefined };
  }

  // 5. Unspecified
  return { mode: "unspecified" };
}

function stripLegacyEffortFields(obj: Record<string, unknown>): boolean {
  let changed = false;

  if ("reasoning_effort" in obj) {
    delete obj.reasoning_effort;
    changed = true;
  }

  if (isRecord(obj.reasoning) && "effort" in obj.reasoning) {
    delete obj.reasoning.effort;
    if (Object.keys(obj.reasoning).length === 0) {
      delete obj.reasoning;
    }
    changed = true;
  }

  if (isRecord(obj.chat_template_kwargs) && "reasoning_effort" in obj.chat_template_kwargs) {
    delete obj.chat_template_kwargs.reasoning_effort;
    if (Object.keys(obj.chat_template_kwargs).length === 0) {
      delete obj.chat_template_kwargs;
    }
    changed = true;
  }

  return changed;
}

export function normalizeChatThinkingBody(params: {
  body: string | Uint8Array | ArrayBuffer | undefined;
  hasThinkingFields: boolean;
  model: string;
  known: boolean;
  thinking: ModelThinkingConfig | undefined;
}): ThinkingBodyResult {
  if (!params.known || params.body == null) {
    return { action: "passthrough" };
  }

  // Case A: Known LEGACY model (no thinking config)
  if (params.thinking === undefined) {
    if (!params.hasThinkingFields) {
      return { action: "passthrough" };
    }
    const obj = parseJsonBody(params.body);
    if (!obj) {
      return { action: "passthrough" };
    }
    return stripLegacyEffortFields(obj)
      ? { action: "rewrite", body: JSON.stringify(obj) }
      : { action: "passthrough" };
  }

  // Case B: Known model with thinking config
  const obj = parseJsonBody(params.body);
  if (!obj) {
    return { action: "passthrough" };
  }

  const thinking = params.thinking;
  const existingCtk = isRecord(obj.chat_template_kwargs) ? obj.chat_template_kwargs : undefined;
  const intent = extractThinkingIntent(obj, existingCtk);
  const highestEffort =
    thinking.efforts.length > 0 ? thinking.efforts[thinking.efforts.length - 1] : undefined;

  let enableThinking: boolean;
  let reasoningEffort: string | undefined;

  if (intent.mode === "disable") {
    if (!thinking.switchable) {
      return {
        action: "reject",
        message: `Model '${params.model}' does not support disabling thinking`,
      };
    }
    enableThinking = false;
  } else if (intent.mode === "enable") {
    enableThinking = true;
    if (highestEffort !== undefined) {
      reasoningEffort =
        typeof intent.effortRaw === "string"
          ? fitThinkingEffort(intent.effortRaw, thinking.efforts)
          : highestEffort;
    }
  } else {
    if (thinking.defaultEffort === null && thinking.switchable) {
      enableThinking = false;
    } else {
      enableThinking = true;
      reasoningEffort = highestEffort;
    }
  }

  // Strip consumed top-level thinking fields
  let removedTopLevel = false;
  if ("reasoning_effort" in obj) {
    delete obj.reasoning_effort;
    removedTopLevel = true;
  }
  if ("enable_thinking" in obj) {
    delete obj.enable_thinking;
    removedTopLevel = true;
  }
  if ("thinking" in obj) {
    delete obj.thinking;
    removedTopLevel = true;
  }
  if (isRecord(obj.reasoning)) {
    if ("effort" in obj.reasoning) {
      delete obj.reasoning.effort;
      removedTopLevel = true;
    }
    if ("enabled" in obj.reasoning) {
      delete obj.reasoning.enabled;
      removedTopLevel = true;
    }
    if (Object.keys(obj.reasoning).length === 0) {
      delete obj.reasoning;
      removedTopLevel = true;
    }
  }

  // Equivalence check to avoid unnecessary re-serialization
  if (!removedTopLevel && existingCtk !== undefined) {
    const sameEnable = existingCtk.enable_thinking === enableThinking;
    const sameEffort =
      reasoningEffort !== undefined
        ? existingCtk.reasoning_effort === reasoningEffort
        : !("reasoning_effort" in existingCtk);
    if (sameEnable && sameEffort) {
      return { action: "passthrough" };
    }
  }

  const nextCtk: Record<string, unknown> = {};
  if (existingCtk) {
    for (const [k, v] of Object.entries(existingCtk)) {
      if (k !== "enable_thinking" && k !== "reasoning_effort") {
        nextCtk[k] = v;
      }
    }
  }
  nextCtk.enable_thinking = enableThinking;
  if (reasoningEffort !== undefined) {
    nextCtk.reasoning_effort = reasoningEffort;
  }

  obj.chat_template_kwargs = nextCtk;
  return { action: "rewrite", body: JSON.stringify(obj) };
}

interface CacheEntry {
  models: Map<string, ModelThinkingConfig | undefined>;
  fetchedAt: number;
}

export function createModelThinkingCache(options?: {
  ttlMs?: number;
  failureCooldownMs?: number;
  unknownRecheckCooldownMs?: number;
  now?: () => number;
}): ModelThinkingCache {
  const ttlMs = options?.ttlMs ?? MODELS_CACHE_TTL_MS;
  const failureCooldownMs = options?.failureCooldownMs ?? MODELS_CACHE_FAILURE_COOLDOWN_MS;
  const unknownRecheckCooldownMs =
    options?.unknownRecheckCooldownMs ?? MODELS_UNKNOWN_RECHECK_COOLDOWN_MS;
  const now = options?.now ?? Date.now;

  const entries = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<CodeFreeOAuthAuth | undefined>>();
  const lastFailureAt = new Map<string, number>();

  const set = (
    key: string,
    models: Map<string, ModelThinkingConfig | undefined>,
    nowMs?: number,
  ): void => {
    entries.set(key, { models, fetchedAt: nowMs ?? now() });
    lastFailureAt.delete(key);
  };

  const resolve = async (params: {
    key: string;
    model: string;
    load: () => Promise<ModelThinkingLoadResult>;
  }): Promise<ResolvedModelThinking> => {
    const { key, model, load } = params;
    const currentMs = now();
    const entry = entries.get(key);
    const isFresh = entry !== undefined && currentMs - entry.fetchedAt < ttlMs;

    if (isFresh && entry.models.has(model)) {
      return { known: true, thinking: entry.models.get(model) };
    }
    if (
      isFresh &&
      !entry.models.has(model) &&
      currentMs - entry.fetchedAt < unknownRecheckCooldownMs
    ) {
      return { known: false, thinking: undefined };
    }

    const failAt = lastFailureAt.get(key);
    if (failAt !== undefined && currentMs - failAt < failureCooldownMs) {
      if (entry?.models.has(model)) {
        return { known: true, thinking: entry.models.get(model) };
      }
      return { known: false, thinking: undefined };
    }

    let pending = inflight.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          const result = await load();
          set(key, result.thinkingByModel, now());
          return result.auth;
        } catch (err) {
          if (err instanceof CodeFreeAuthError && err.signIn === "expired") {
            throw err;
          }
          lastFailureAt.set(key, now());
          return undefined;
        }
      })().finally(() => {
        inflight.delete(key);
      });
      inflight.set(key, pending);
    }

    const loadedAuth = await pending;
    const updated = entries.get(key) ?? entry;
    if (updated?.models.has(model)) {
      return {
        known: true,
        thinking: updated.models.get(model),
        ...(loadedAuth ? { auth: loadedAuth } : {}),
      };
    }
    return {
      known: false,
      thinking: undefined,
      ...(loadedAuth ? { auth: loadedAuth } : {}),
    };
  };

  return { set, resolve };
}
