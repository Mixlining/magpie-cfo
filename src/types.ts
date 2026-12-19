export interface ResolvedPluginOptions {
  readonly clientVersion: string;
  readonly userAgent: string;
}

export interface CodeFreeOAuthAuth {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  refreshExpires?: number;
  userId: string;
  uid?: string;
  accountId?: string;
  name?: string;
  clientId?: string;
  baseUrl?: string;
}

export interface ParsedToken {
  cfToken: string;
  expiresIn: number;
  refreshCfToken: string;
  refreshCfTokenExpiresIn: number;
  userId: string;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PluginClientLike {
  auth?: {
    set?: (args: { path: { id: string }; body: CodeFreeOAuthAuth }) => Promise<unknown>;
    lock?: <T>(
      args: { path: { id: string } },
      fn: (stored: unknown) => Promise<T> | T,
    ) => Promise<T>;
  };
  app?: {
    log?: (args: {
      body: { service?: string; level?: string; message: string };
    }) => Promise<unknown>;
  };
}

export interface PluginInputLike {
  client?: PluginClientLike;
  directory?: string;
  worktree?: string;
  project?: unknown;
}

export interface MagpieModel {
  id: string;
  providerID: string;
  name: string;
  api: { id: string; url: string; npm: string };
  status: "active" | "beta" | "alpha" | "deprecated";
  headers: Record<string, string>;
  options: Record<string, unknown>;
  cost: { input: number; output: number; cache: { read: number; write: number } };
  limit: { context: number; input: number; output: number };
  capabilities: {
    temperature: boolean;
    reasoning: boolean;
    toolcall: boolean;
    attachment: boolean;
    input: { text: boolean; image: boolean; audio: boolean; video: boolean; pdf: boolean };
    output: { text: boolean; image: boolean; audio: boolean; video: boolean; pdf: boolean };
    interleaved: { field: string };
  };
  release_date: string;
  variants: Record<string, unknown>;
}

export class CodeFreeAuthError extends Error {
  readonly status?: number;
  readonly signIn?: "expired";

  constructor(message: string, options?: { status?: number; signIn?: "expired"; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CodeFreeAuthError";
    this.status = options?.status;
    this.signIn = options?.signIn;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isOAuthAuth(value: unknown): value is CodeFreeOAuthAuth {
  return isRecord(value) && value.type === "oauth";
}
