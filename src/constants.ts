export const PROVIDER_ID = "codefree";
export const PROVIDER_NAME = "CodeFree";

export const PROD_BASE_URL = "https://www.srdcloud.cn";
export const PROD_CLIENT_ID = "2542334461226y3rzqmr";
export const PROD_CLIENT_SECRET = "254233446135xuMOKaXTmgNMby4f42Ae7DRhEBAe";
export const SIGNING_SECRET_BASE64 = "HJhzHSFDctmDwSiXLdiidecX8p1uBmG2HHbTf5rD9n4=";

export const OAUTH_AUTHORIZE_PATH = "/login/oauth/authorize";
export const OAUTH_REDIRECT_URI = `${PROD_BASE_URL}/login/oauth-srdcloud-redirect`;
export const OAUTH_TOKEN_PATH = "/api/usercenterbackend/oauth/access_token";
export const OAUTH_USER_INFO_PATH = "/api/usercenterbackend/user";

export const CHAT_COMPLETIONS_PATH = "/api/acbackend/codechat/v1/completions";
export const MODELS_PATH_PREFIX = "/api/acbackend/modelmgr/v1/clients/codefree-o/versions/";
export const EMBEDDINGS_PATH = "/api/aebackend/codefree-embedding-svc/v1/text-to-embedding-vector";

export const DEFAULT_CLIENT_VERSION = "1.13.0";
export const DEFAULT_USER_AGENT =
  "CodeFree-O/1.13.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14";

export const CLIENT_TYPE = "codefree-o";
export const CHAT_SUB_SERVICE = "codefree_o_chat";
export const QUOTA_SCHEMA_VERSION = "1";
export const DEFAULT_PROJECT_ID = "0";

export const REFRESH_LEAD_MS = 60_000;
export const DEFAULT_ACCESS_EXPIRES_IN_SEC = 7200;
export const DEFAULT_REFRESH_EXPIRES_IN_SEC = 604800;

export const OAUTH_TIMEOUT_MS = 30_000;
export const MODELS_TIMEOUT_MS = 30_000;
export const MODELS_LAZY_TIMEOUT_MS = 5_000;
export const MODELS_CACHE_TTL_MS = 10 * 60_000;
export const MODELS_CACHE_FAILURE_COOLDOWN_MS = 60_000;
export const MODELS_UNKNOWN_RECHECK_COOLDOWN_MS = 60_000;

export const INTERNAL_SESSION_HEADER = "x-codefree-internal-session";
export const MAGPIE_SESSION_HEADER = "x-magpie-session";
export const MAGPIE_SIGN_IN_HEADER = "X-Magpie-Sign-In";

export const DEFAULT_INPUT_LIMIT = 80_000;
export const DEFAULT_OUTPUT_LIMIT = 8_000;

export const PKCE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
