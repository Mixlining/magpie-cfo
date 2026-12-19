import { createHmac, randomUUID as nodeRandomUUID } from "node:crypto";
import { PROD_CLIENT_ID, SIGNING_SECRET_BASE64 } from "./constants.ts";

const DEFAULT_SIGNING_KEY = Buffer.from(SIGNING_SECRET_BASE64, "base64");

export function signRequest(
  method: string,
  appId: string = PROD_CLIENT_ID,
  deps?: { now?: () => number; randomUUID?: () => string; signingKey?: Buffer },
): { appId: string; timestamp: string; nonce: string; signature: string } {
  const timestamp = String(Math.floor((deps?.now ?? Date.now)() / 1000));
  const nonce = (deps?.randomUUID ?? nodeRandomUUID)();
  const payload = `${method.toUpperCase()}\n${appId}\n${timestamp}\n${nonce}`;
  const signature = createHmac("sha256", deps?.signingKey ?? DEFAULT_SIGNING_KEY)
    .update(payload, "utf8")
    .digest("base64");

  return { appId, timestamp, nonce, signature };
}
