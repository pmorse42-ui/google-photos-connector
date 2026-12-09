import assert from "node:assert/strict";
import type { Hono } from "hono";

export const TEST_KEY = "test-mcp-api-key-0123456789";

export function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    MCP_API_KEY: TEST_KEY,
    GOOGLE_CLIENT_ID: "client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "client-secret-value",
    PUBLIC_BASE_URL: "https://photos.example.com",
    TOKEN_ENCRYPTION_KEY: "test-encryption-key-0123456789",
    ...extra,
  };
}

export interface RecordedCall {
  url: string;
  method: string;
  authorization: string | null;
  body: string | null;
}

const photo = {
  id: "photo-1",
  createTime: "2024-06-01T12:00:00Z",
  type: "PHOTO",
  mediaFile: {
    baseUrl: "https://lh3.googleusercontent.com/photo-bytes",
    mimeType: "image/jpeg",
    filename: "vacation.jpg",
    mediaFileMetadata: { width: 4000, height: 3000 },
  },
};

const video = {
  id: "video-1",
  createTime: "2024-07-01T12:00:00Z",
  type: "VIDEO",
  mediaFile: {
    baseUrl: "https://lh3.googleusercontent.com/video-bytes",
    mimeType: "video/mp4",
    filename: "clip.mp4",
    mediaFileMetadata: {
      width: 1920,
      height: 1080,
      videoMetadata: { processingStatus: "READY" },
    },
  },
};

export function createGoogleMock(): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string"
      ? init.body
      : init?.body instanceof URLSearchParams
        ? init.body.toString()
        : null;
    calls.push({ url, method, authorization: headers.get("authorization"), body });

    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      const params = new URLSearchParams(body ?? "");
      return Response.json({
        access_token: "access-123",
        expires_in: 3600,
        refresh_token: params.get("grant_type") === "authorization_code" ? "refresh-from-google-secret" : undefined,
        token_type: "Bearer",
        scope: "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
      });
    }

    if (url === "https://photospicker.googleapis.com/v1/sessions" && method === "POST") {
      return Response.json({
        id: "sess-1",
        pickerUri: "https://photos.google.com/picker/session/sess-1?hl=en",
        pollingConfig: { pollInterval: "2s", timeoutIn: "300s" },
        mediaItemsSet: false,
        expireTime: "2026-12-09T18:00:00Z",
      });
    }

    if (url.includes("/sessions/waiting") && method === "GET") {
      return Response.json({
        id: "waiting",
        mediaItemsSet: false,
        pollingConfig: { pollInterval: "5s", timeoutIn: "300s" },
      });
    }

    if (url.includes("/sessions/") && method === "DELETE") {
      return new Response(null, { status: 200 });
    }

    if (url.includes("/sessions/") && method === "GET") {
      return Response.json({ id: "sess-1", mediaItemsSet: true, expireTime: "2026-12-09T18:00:00Z" });
    }

    if (url.startsWith("https://photospicker.googleapis.com/v1/mediaItems")) {
      const sessionId = new URL(url).searchParams.get("sessionId");
      if (sessionId === "waiting") {
        return Response.json(
          { error: { code: 400, message: "FAILED_PRECONDITION: media items are not set", status: "FAILED_PRECONDITION" } },
          { status: 400 },
        );
      }
      if (sessionId === "large-video") {
        return Response.json({
          mediaItems: [{
            ...video,
            id: "video-large",
            mediaFile: { ...video.mediaFile, baseUrl: "https://lh3.googleusercontent.com/video-large" },
          }],
        });
      }
      return Response.json({ mediaItems: [photo, video], nextPageToken: "page-2" });
    }

    if (url.startsWith("https://lh3.googleusercontent.com/photo-bytes")) {
      assert.equal(url.endsWith("=d"), true);
      return new Response(Buffer.from("jpeg-bytes"), {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": String(Buffer.byteLength("jpeg-bytes")) },
      });
    }

    if (url.startsWith("https://lh3.googleusercontent.com/video-bytes")) {
      assert.equal(url.endsWith("=dv"), true);
      return new Response(Buffer.from("video-bytes"), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": String(Buffer.byteLength("video-bytes")) },
      });
    }

    if (url.startsWith("https://lh3.googleusercontent.com/video-large")) {
      assert.equal(url.endsWith("=dv"), true);
      return new Response(Buffer.from("x"), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "5000000" },
      });
    }

    return new Response(`no mock for ${method} ${url}`, { status: 404 });
  };
  return { fetchImpl, calls };
}

export async function rpc(
  app: Hono,
  key: string | null,
  method: string,
  params?: unknown,
  id = 1,
): Promise<{ status: number; json: JsonRpc }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (key) headers.authorization = `Bearer ${key}`;
  const response = await app.request("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  return { status: response.status, json: parseMcp(text) };
}

interface JsonRpc {
  jsonrpc?: string;
  id?: number | string | null;
  result?: {
    content?: Array<Record<string, unknown>>;
    isError?: boolean;
    tools?: Array<{ name: string }>;
    protocolVersion?: string;
  };
  error?: { message?: string };
}

function parseMcp(text: string): JsonRpc {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Empty MCP response");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as JsonRpc | JsonRpc[];
    return Array.isArray(parsed) ? parsed[0]! : parsed;
  }
  const data = trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (!data.length) throw new Error(`Unparsed MCP response: ${trimmed.slice(0, 500)}`);
  return JSON.parse(data[data.length - 1]!) as JsonRpc;
}

export function toolText(message: JsonRpc): string {
  const content = message.result?.content ?? [];
  return content.filter((block) => block.type === "text").map((block) => String(block.text)).join("\n");
}

export async function callTool(app: Hono, name: string, args: Record<string, unknown> = {}): Promise<JsonRpc> {
  const response = await rpc(app, TEST_KEY, "tools/call", { name, arguments: args });
  assert.equal(response.status, 200, response.json.error?.message ?? JSON.stringify(response.json));
  assert.equal(response.json.error, undefined);
  return response.json;
}
