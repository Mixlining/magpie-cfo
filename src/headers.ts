import {
  CHAT_SUB_SERVICE,
  CLIENT_TYPE,
  DEFAULT_PROJECT_ID,
  PROD_CLIENT_ID,
  QUOTA_SCHEMA_VERSION,
} from "./constants.ts";
import { signRequest } from "./signer.ts";

export interface SignedHeaderBase {
  token: string;
  userId: string;
  userAgent?: string;
  now?: () => number;
  randomUUID?: () => string;
}

export interface ChatHeaderParams extends SignedHeaderBase {
  modelName: string;
  stream: boolean;
  clientVersion: string;
  sessionId?: string;
}

/**
 * Builds signed base headers from a fresh empty Headers instance.
 * Never copies or inherits any inbound client headers.
 */
export function buildAuthBaseHeaders(method: string, params: SignedHeaderBase): Headers {
  const sig = signRequest(method, PROD_CLIENT_ID, {
    now: params.now,
    randomUUID: params.randomUUID,
  });

  const headers = new Headers();
  headers.set("X-Cf-Token", params.token);
  headers.set("userId", params.userId);
  headers.set("projectId", DEFAULT_PROJECT_ID);
  headers.set("X-Cf-AppId", sig.appId);
  headers.set("X-Cf-Timestamp", sig.timestamp);
  headers.set("X-Cf-Nonce", sig.nonce);
  headers.set("X-Cf-Signature", sig.signature);
  if (params.userAgent) {
    headers.set("User-Agent", params.userAgent);
  }
  return headers;
}

export function buildChatHeaders(params: ChatHeaderParams): Headers {
  const headers = buildAuthBaseHeaders("POST", params);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", params.stream ? "text/event-stream" : "application/json");
  headers.set("X-Codefree-Quota-Schema", QUOTA_SCHEMA_VERSION);
  headers.set("subService", CHAT_SUB_SERVICE);
  headers.set("clientType", CLIENT_TYPE);
  headers.set("clientVersion", params.clientVersion);
  headers.set("modelName", params.modelName);

  const sessionId = params.sessionId?.trim();
  if (sessionId) {
    headers.set("sessionId", sessionId);
  }
  return headers;
}

export function buildModelsHeaders(params: SignedHeaderBase): Headers {
  const headers = buildAuthBaseHeaders("GET", params);
  headers.set("Accept", "application/json");
  return headers;
}

export function buildEmbeddingsHeaders(params: SignedHeaderBase): Headers {
  const headers = buildAuthBaseHeaders("POST", params);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  return headers;
}
