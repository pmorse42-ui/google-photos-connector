import { PICKER_API, GOOGLE_TOKEN_URL, INLINE_MEDIA_BYTES } from "./constants.js";
import { PublicError } from "./token-store.js";
import type { StoredTokens, TokenRepository } from "./token-store.js";

export class GoogleApiError extends PublicError {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`Google Photos returned ${status}: ${message}`);
    this.name = "GoogleApiError";
    this.status = status;
  }
}

export interface PickingSession {
  id: string;
  pickerUri?: string;
  mediaItemsSet?: boolean;
  expireTime?: string;
  pollingConfig?: {
    pollInterval?: string;
    timeoutIn?: string;
  };
}

export interface PickedMediaItem {
  id: string;
  createTime?: string;
  type?: "TYPE_UNSPECIFIED" | "PHOTO" | "VIDEO" | string;
  mediaFile?: {
    baseUrl?: string;
    mimeType?: string;
    filename?: string;
    mediaFileMetadata?: {
      width?: number;
      height?: number;
      videoMetadata?: {
        processingStatus?: string;
      };
    };
  };
}

type Env = NodeJS.ProcessEnv;

export interface GoogleClientOptions {
  env: Env;
  fetchImpl?: typeof fetch;
  repository: TokenRepository;
  now?: () => number;
}

function fetchOf(options: GoogleClientOptions): typeof fetch {
  return options.fetchImpl ?? fetch;
}

function nowOf(options: GoogleClientOptions): number {
  return (options.now ?? Date.now)();
}

export function withAutoclose(pickerUri: string): string {
  const url = new URL(pickerUri);
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/autoclose")) {
    url.pathname = `${path}/autoclose`;
  }
  return url.toString();
}

export function isVideoItem(item: PickedMediaItem): boolean {
  if (item.type === "VIDEO") return true;
  return (item.mediaFile?.mimeType ?? "").startsWith("video/");
}

/** Full-resolution download URL. Images use `=d`. Videos use `=dv`. */
export function fullDownloadUrl(baseUrl: string, video: boolean): string {
  const suffix = video ? "=dv" : "=d";
  if (baseUrl.endsWith(suffix)) return baseUrl;
  const param = baseUrl.match(/=(dv|d|w\d[\w-]*)(?:$)/);
  if (param && typeof param.index === "number") {
    return `${baseUrl.slice(0, param.index)}${suffix}`;
  }
  return `${baseUrl}${suffix}`;
}

function googleHostAllowed(hostname: string): boolean {
  return (
    hostname === "googleusercontent.com" ||
    hostname.endsWith(".googleusercontent.com") ||
    hostname === "googleapis.com" ||
    hostname.endsWith(".googleapis.com") ||
    hostname === "google.com" ||
    hostname.endsWith(".google.com")
  );
}

async function readError(response: Response): Promise<string> {
  const text = await response.text();
  if (!text) return response.statusText || "Unknown error";
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // Google sometimes returns plain text.
  }
  return text.slice(0, 500);
}

export async function authorizedGet(
  url: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  followMediaRedirects: boolean,
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const hostname = new URL(current).hostname;
    if (!googleHostAllowed(hostname)) {
      throw new PublicError("Refusing to download media from an unexpected host.");
    }
    const response = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "*/*",
        "User-Agent": "google-photos-connector/1.0",
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!followMediaRedirects || !location) {
        throw new PublicError("Google returned an unexpected redirect.");
      }
      current = new URL(location, current).toString();
      continue;
    }
    return response;
  }
  throw new PublicError("Google redirected the download too many times.");
}

async function pickerRequest<T>(
  url: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  init?: { method?: string; body?: string },
): Promise<T> {
  const headers = new Headers({
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "User-Agent": "google-photos-connector/1.0",
  });
  if (init?.body) headers.set("Content-Type", "application/json");
  const response = await fetchImpl(url, {
    method: init?.method ?? "GET",
    headers,
    body: init?.body,
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new PublicError("Google returned an unexpected redirect.");
  }
  if (response.status === 204 || (response.status === 200 && init?.method === "DELETE")) {
    await response.body?.cancel();
    return {} as T;
  }
  const text = await response.text();
  if (!response.ok) {
    let message = text || response.statusText || "Unknown error";
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string };
      if (typeof parsed.error === "string") message = parsed.error;
      else if (parsed.error?.message) message = parsed.error.message;
    } catch {
      message = text.slice(0, 500);
    }
    throw new GoogleApiError(response.status, message);
  }
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

export async function exchangeAuthCode(
  env: Env,
  fetchImpl: typeof fetch,
  code: string,
  redirectUri: string,
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    code,
    client_id: required(env.GOOGLE_CLIENT_ID, "GOOGLE_CLIENT_ID"),
    client_secret: required(env.GOOGLE_CLIENT_SECRET, "GOOGLE_CLIENT_SECRET"),
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
  });
  if (!response.ok) {
    throw new GoogleApiError(response.status, await readError(response));
  }
  return (await response.json()) as TokenResponse;
}

async function refreshAccessToken(env: Env, fetchImpl: typeof fetch, refreshToken: string): Promise<TokenResponse> {
  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: required(env.GOOGLE_CLIENT_ID, "GOOGLE_CLIENT_ID"),
    client_secret: required(env.GOOGLE_CLIENT_SECRET, "GOOGLE_CLIENT_SECRET"),
    grant_type: "refresh_token",
  });
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
  });
  if (!response.ok) {
    const message = await readError(response);
    if (/invalid_grant/i.test(message)) {
      throw new PublicError(
        "The saved Google login expired or was revoked. Open /auth/login and connect again. In Google's Testing mode, refresh tokens expire after 7 days.",
      );
    }
    throw new GoogleApiError(response.status, message);
  }
  return (await response.json()) as TokenResponse;
}

function required(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new PublicError(`Set ${name} in the environment before connecting Google Photos.`);
  }
  return trimmed;
}

export async function getAccessToken(options: GoogleClientOptions): Promise<string> {
  const tokens = await options.repository.load();
  if (!tokens?.refreshToken) {
    throw new PublicError(
      "Google Photos is not connected yet. Open /auth/login, enter the MCP API key, and approve access with the Google account that owns the photos.",
    );
  }
  const now = nowOf(options);
  if (tokens.accessToken && tokens.accessTokenExpiresAt && tokens.accessTokenExpiresAt > now + 30_000) {
    return tokens.accessToken;
  }
  const refreshed = await refreshAccessToken(options.env, fetchOf(options), tokens.refreshToken);
  if (!refreshed.access_token) {
    throw new PublicError("Google did not return an access token.");
  }
  const updated: StoredTokens = {
    ...tokens,
    accessToken: refreshed.access_token,
    accessTokenExpiresAt: now + (refreshed.expires_in ?? 3600) * 1000,
    scope: refreshed.scope ?? tokens.scope,
    updatedAt: new Date(now).toISOString(),
  };
  await options.repository.save(updated);
  return refreshed.access_token;
}

export async function createPickerSession(
  options: GoogleClientOptions,
  maxItemCount?: number,
): Promise<PickingSession> {
  const accessToken = await getAccessToken(options);
  const body =
    maxItemCount && maxItemCount > 0
      ? JSON.stringify({ pickingConfig: { maxItemCount: String(maxItemCount) } })
      : "{}";
  const session = await pickerRequest<PickingSession>(`${PICKER_API}/sessions`, accessToken, fetchOf(options), {
    method: "POST",
    body,
  });
  if (!session.id || !session.pickerUri) {
    throw new PublicError("Google did not return a picker session id and link.");
  }
  return session;
}

export async function getPickerSession(options: GoogleClientOptions, sessionId: string): Promise<PickingSession> {
  const accessToken = await getAccessToken(options);
  return pickerRequest<PickingSession>(
    `${PICKER_API}/sessions/${encodeURIComponent(sessionId)}`,
    accessToken,
    fetchOf(options),
  );
}

export async function deletePickerSession(options: GoogleClientOptions, sessionId: string): Promise<void> {
  const accessToken = await getAccessToken(options);
  await pickerRequest<Record<string, never>>(
    `${PICKER_API}/sessions/${encodeURIComponent(sessionId)}`,
    accessToken,
    fetchOf(options),
    { method: "DELETE" },
  );
}

export interface MediaList {
  mediaItems: PickedMediaItem[];
  nextPageToken?: string;
}

export async function listMediaItems(
  options: GoogleClientOptions,
  sessionId: string,
  pageSize?: number,
  pageToken?: string,
): Promise<MediaList> {
  const accessToken = await getAccessToken(options);
  const url = new URL(`${PICKER_API}/mediaItems`);
  url.searchParams.set("sessionId", sessionId);
  if (pageSize) url.searchParams.set("pageSize", String(pageSize));
  if (pageToken) url.searchParams.set("pageToken", pageToken);
  const result = await pickerRequest<{ mediaItems?: PickedMediaItem[]; nextPageToken?: string }>(
    url.toString(),
    accessToken,
    fetchOf(options),
  );
  return {
    mediaItems: result.mediaItems ?? [],
    nextPageToken: result.nextPageToken,
  };
}

export async function findMediaItem(
  options: GoogleClientOptions,
  sessionId: string,
  mediaId: string,
): Promise<PickedMediaItem> {
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page++) {
    const listed = await listMediaItems(options, sessionId, 100, pageToken);
    const found = listed.mediaItems.find((item) => item.id === mediaId);
    if (found) return found;
    if (!listed.nextPageToken) break;
    pageToken = listed.nextPageToken;
  }
  throw new PublicError(
    "That media item is not in this picker session. Call list_picked_media to see the ids the owner picked.",
  );
}

export async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Buffer | null; tooBig: boolean; size: number }> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    return { bytes: null, tooBig: true, size: declared };
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) return { bytes: null, tooBig: true, size: buf.length };
    return { bytes: buf, tooBig: false, size: buf.length };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return { bytes: null, tooBig: true, size };
    }
    chunks.push(Buffer.from(value));
  }
  return { bytes: Buffer.concat(chunks), tooBig: false, size };
}

export async function downloadItemBytes(
  options: GoogleClientOptions,
  item: PickedMediaItem,
): Promise<{ bytes: Buffer | null; tooBig: boolean; size: number; mimeType: string; filename: string; video: boolean }> {
  const baseUrl = item.mediaFile?.baseUrl;
  if (!baseUrl) throw new PublicError("Google did not return a download URL for this item.");
  const video = isVideoItem(item);
  const status = item.mediaFile?.mediaFileMetadata?.videoMetadata?.processingStatus;
  if (video && (status === "PROCESSING" || status === "FAILED")) {
    throw new PublicError(
      `This video is not ready to download (processing status: ${status}). Wait until it is READY, then call download_media again.`,
    );
  }
  const accessToken = await getAccessToken(options);
  const response = await authorizedGet(fullDownloadUrl(baseUrl, video), accessToken, fetchOf(options), true);
  if (!response.ok) {
    throw new GoogleApiError(response.status, await readError(response));
  }
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || item.mediaFile?.mimeType || (video ? "video/mp4" : "image/jpeg");
  const capped = await readCapped(response, INLINE_MEDIA_BYTES);
  return {
    ...capped,
    mimeType,
    filename: item.mediaFile?.filename || (video ? "video.mp4" : "photo.jpg"),
    video,
  };
}

export function safeFilename(name: string): string {
  const cleaned = name.replace(/[\r\n"]/g, "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return cleaned || "media";
}
