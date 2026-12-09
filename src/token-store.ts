import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { decryptString, encryptString } from "./crypto.js";

export interface StoredTokens {
  refreshToken: string;
  accessToken?: string;
  accessTokenExpiresAt?: number;
  scope?: string;
  updatedAt: string;
}

export type TokenPersistence = "upstash" | "file" | "memory";

export interface TokenRepository {
  load(): Promise<StoredTokens | null>;
  save(tokens: StoredTokens): Promise<TokenPersistence>;
}

export class PublicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicError";
  }
}

type Env = NodeJS.ProcessEnv;

const envAccessCache = new Map<string, StoredTokens>();

export function clearEnvAccessCache(): void {
  envAccessCache.clear();
}

export function upstashConfig(env: Env): { url: string; token: string } | null {
  const url = (env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || "").trim().replace(/\/$/, "");
  const token = (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || "").trim();
  if (!url || !token) return null;
  return { url, token };
}

function encryptionSecret(env: Env): string {
  const secret = env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!secret || secret.length < 16) {
    throw new PublicError(
      "Set TOKEN_ENCRYPTION_KEY to a long random string so the Google refresh token can be encrypted before it is stored.",
    );
  }
  return secret;
}

function parseStored(json: string): StoredTokens {
  const value = JSON.parse(json) as StoredTokens;
  if (!value || typeof value.refreshToken !== "string" || !value.refreshToken) {
    throw new PublicError("The stored Google token record is missing a refresh token.");
  }
  return value;
}

const REDIS_KEY = "google-photos-connector:owner";

async function upstashCommand(
  config: { url: string; token: string },
  command: unknown[],
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const response = await fetchImpl(config.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  const text = await response.text();
  let payload: { result?: unknown; error?: string };
  try {
    payload = JSON.parse(text) as { result?: unknown; error?: string };
  } catch {
    throw new PublicError(`Upstash returned a response that was not JSON (HTTP ${response.status}).`);
  }
  if (!response.ok || payload.error) {
    throw new PublicError(`Upstash request failed: ${payload.error || response.statusText || response.status}`);
  }
  return payload.result;
}

function filePath(env: Env): string {
  return env.TOKEN_STORE_PATH?.trim() || path.join(".data", "owner-token.json");
}

async function readFileStore(destination: string, env: Env): Promise<StoredTokens | null> {
  let raw: string;
  try {
    raw = await readFile(destination, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: { ciphertext?: string };
  try {
    parsed = JSON.parse(raw) as { ciphertext?: string };
  } catch {
    throw new PublicError("The local token file is not valid JSON.");
  }
  if (!parsed.ciphertext) return null;
  try {
    return await Promise.resolve(readEncrypted(parsed.ciphertext, env));
  } catch (error) {
    if (error instanceof PublicError) throw error;
    if (error instanceof Error) throw new PublicError(error.message);
    throw error;
  }
}

async function readEncrypted(ciphertext: string, env: Env): Promise<StoredTokens> {
  return parseStored(decryptString(ciphertext, encryptionSecret(env)));
}

export function createRepository(env: Env, fetchImpl: typeof fetch = fetch): TokenRepository {
  const upstash = upstashConfig(env);
  const onVercel = env.VERCEL === "1";

  return {
    async load() {
      if (upstash) {
        const result = await upstashCommand(upstash, ["GET", REDIS_KEY], fetchImpl);
        if (typeof result === "string" && result) {
          return readEncrypted(result, env);
        }
      }
      if (!onVercel) {
        const fromFile = await readFileStore(filePath(env), env);
        if (fromFile) return fromFile;
      }
      const refresh = env.GOOGLE_REFRESH_TOKEN?.trim();
      if (refresh) {
        return envAccessCache.get(refresh) ?? { refreshToken: refresh, updatedAt: "" };
      }
      return null;
    },

    async save(tokens) {
      if (!tokens.refreshToken) {
        throw new PublicError("Google did not return a refresh token.");
      }
      if (upstash) {
        const ciphertext = encryptString(JSON.stringify(tokens), encryptionSecret(env));
        await upstashCommand(upstash, ["SET", REDIS_KEY, ciphertext], fetchImpl);
        return "upstash";
      }
      if (!onVercel) {
        const ciphertext = encryptString(JSON.stringify(tokens), encryptionSecret(env));
        const destination = filePath(env);
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, `${JSON.stringify({ v: 1, ciphertext })}\n`, { mode: 0o600 });
        return "file";
      }
      envAccessCache.set(tokens.refreshToken, tokens);
      return "memory";
    },
  };
}

export function memoryRepository(initial: StoredTokens | null = null): TokenRepository & {
  snapshot(): StoredTokens | null;
} {
  let current = initial;
  return {
    async load() {
      return current;
    },
    async save(tokens) {
      current = tokens;
      return "memory";
    },
    snapshot() {
      return current;
    },
  };
}
