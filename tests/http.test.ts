import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { PHOTOS_PICKER_SCOPE } from "../src/constants.js";
import { createApp } from "../src/http.js";
import { memoryRepository } from "../src/token-store.js";
import { TEST_KEY, callTool, createGoogleMock, rpc, testEnv, toolText } from "./mcp.js";

function connectedApp(extraEnv: NodeJS.ProcessEnv = {}) {
  const google = createGoogleMock();
  const repository = memoryRepository({
    refreshToken: "refresh-already-saved",
    accessToken: "access-123",
    accessTokenExpiresAt: Date.now() + 60 * 60 * 1000,
    updatedAt: "2026-12-09T00:00:00.000Z",
  });
  const app = createApp({
    env: testEnv(extraEnv),
    fetchImpl: google.fetchImpl,
    repository,
    now: () => Date.parse("2026-12-09T12:00:00Z"),
  });
  return { app, google, repository };
}

describe("MCP endpoint", () => {
  it("rejects requests without the owner bearer token", async () => {
    const { app, google } = connectedApp();
    const missing = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(missing.status, 401);
    const wrong = await rpc(app, "wrong-key-but-long-enough", "tools/list");
    assert.equal(wrong.status, 401);
    assert.equal(google.calls.length, 0);
  });

  it("lists the five picker tools", async () => {
    const { app } = connectedApp();
    const listed = await rpc(app, TEST_KEY, "tools/list");
    const names = (listed.json.result?.tools ?? []).map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "create_picker_session",
      "delete_picker_session",
      "download_media",
      "get_picker_session",
      "list_picked_media",
    ]);
  });

  it("creates a session whose picker link autoclose-closes", async () => {
    const { app, google } = connectedApp();
    const result = await callTool(app, "create_picker_session", { maxItemCount: 3 });
    const text = toolText(result);
    assert.match(text, /https:\/\/photos\.google\.com\/picker\/session\/sess-1\/autoclose\?hl=en/);
    assert.match(text, /sess-1/);
    const post = google.calls.find((call) => call.url.endsWith("/v1/sessions") && call.method === "POST");
    assert.ok(post);
    assert.equal(post?.authorization, "Bearer access-123");
    assert.equal(JSON.parse(post?.body ?? "{}").pickingConfig.maxItemCount, "3");
  });

  it("reports when the owner has not finished picking and when they have", async () => {
    const { app } = connectedApp();
    const waiting = JSON.parse(toolText(await callTool(app, "get_picker_session", { sessionId: "waiting" })));
    assert.equal(waiting.mediaItemsSet, false);
    assert.equal(waiting.pollingConfig.pollInterval, "5s");
    const ready = JSON.parse(toolText(await callTool(app, "get_picker_session", { sessionId: "sess-1" })));
    assert.equal(ready.mediaItemsSet, true);
  });

  it("lists picked media with dimensions and a proxy url, not the Google base url", async () => {
    const { app } = connectedApp();
    const payload = JSON.parse(toolText(await callTool(app, "list_picked_media", { sessionId: "sess-1" })));
    assert.equal(payload.items.length, 2);
    assert.equal(payload.nextPageToken, "page-2");
    const photo = payload.items[0];
    assert.equal(photo.id, "photo-1");
    assert.equal(photo.filename, "vacation.jpg");
    assert.equal(photo.mimeType, "image/jpeg");
    assert.equal(photo.createTime, "2024-06-01T12:00:00Z");
    assert.equal(photo.width, 4000);
    assert.equal(photo.height, 3000);
    assert.match(photo.proxyDownloadUrl, /^https:\/\/photos\.example\.com\/media\//);
    assert.equal(JSON.stringify(payload).includes("googleusercontent"), false);
    assert.equal(JSON.stringify(payload).includes("photo-bytes"), false);
  });

  it("returns an inline photo and a curl-able proxy, using =d and the OAuth bearer", async () => {
    const { app, google } = connectedApp();
    const result = await callTool(app, "download_media", { sessionId: "sess-1", mediaId: "photo-1" });
    const text = JSON.parse(toolText(result));
    assert.equal(text.downloadParameter, "=d");
    assert.equal(text.delivery, "inline-image-and-proxy-url");
    const image = result.result?.content?.find((block) => block.type === "image");
    assert.equal(image?.mimeType, "image/jpeg");
    assert.equal(Buffer.from(String(image?.data), "base64").toString(), "jpeg-bytes");
    const download = google.calls.find((call) => call.url.includes("photo-bytes"));
    assert.equal(download?.authorization, "Bearer access-123");
    assert.equal(download?.url.endsWith("=d"), true);

    const proxy = await app.request(new URL(text.proxyDownloadUrl).pathname);
    assert.equal(proxy.status, 200);
    assert.equal(proxy.headers.get("content-type"), "image/jpeg");
    assert.equal(await proxy.text(), "jpeg-bytes");
    assert.equal(proxy.headers.get("www-authenticate"), null);
  });

  it("downloads a video with =dv and keeps a large video on the proxy url", async () => {
    const { app, google } = connectedApp();
    const small = await callTool(app, "download_media", { sessionId: "sess-1", mediaId: "video-1" });
    const smallBody = JSON.parse(toolText(small));
    assert.equal(smallBody.downloadParameter, "=dv");
    assert.equal(smallBody.delivery, "inline-resource-and-proxy-url");
    const resource = small.result?.content?.find((block) => block.type === "resource") as {
      resource?: { blob?: string; mimeType?: string };
    };
    assert.equal(resource.resource?.mimeType, "video/mp4");
    assert.equal(Buffer.from(resource.resource?.blob ?? "", "base64").toString(), "video-bytes");
    const link = small.result?.content?.find((block) => block.type === "resource_link");
    assert.equal(link?.uri, smallBody.proxyDownloadUrl);
    assert.equal(google.calls.find((call) => call.url.includes("video-bytes"))?.url.endsWith("=dv"), true);

    const large = await callTool(app, "download_media", { sessionId: "large-video", mediaId: "video-large" });
    const largeBody = JSON.parse(toolText(large));
    assert.equal(largeBody.delivery, "proxy-url");
    assert.equal(large.result?.content?.some((block) => block.type === "resource" || block.type === "image"), false);
    const proxied = await app.request(new URL(largeBody.proxyDownloadUrl).pathname);
    assert.equal(proxied.status, 200);
    assert.equal(await proxied.text(), "x");
  });

  it("rejects an expired or tampered download link", async () => {
    let now = Date.parse("2026-12-09T12:00:00Z");
    const google = createGoogleMock();
    const app = createApp({
      env: testEnv(),
      fetchImpl: google.fetchImpl,
      now: () => now,
      repository: memoryRepository({
        refreshToken: "refresh-already-saved",
        accessToken: "access-123",
        accessTokenExpiresAt: now + 60 * 60 * 1000,
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    });
    const listed = JSON.parse(toolText(await callTool(app, "list_picked_media", { sessionId: "sess-1" })));
    const path = new URL(listed.items[0].proxyDownloadUrl).pathname;
    now += 16 * 60 * 1000;
    const expired = await app.request(path);
    assert.equal(expired.status, 403);
    const tampered = await app.request(`${path}x`);
    assert.equal(tampered.status, 403);
  });

  it("deletes the picker session", async () => {
    const { app, google } = connectedApp();
    const result = JSON.parse(toolText(await callTool(app, "delete_picker_session", { sessionId: "sess-1" })));
    assert.equal(result.deleted, true);
    const deleted = google.calls.find((call) => call.method === "DELETE");
    assert.equal(deleted?.url, "https://photospicker.googleapis.com/v1/sessions/sess-1");
    assert.equal(deleted?.authorization, "Bearer access-123");
  });

  it("refreshes an expired Google access token and reports a dead login", async () => {
    const google = createGoogleMock();
    const repository = memoryRepository({
      refreshToken: "refresh-already-saved",
      accessToken: "stale-access-token",
      accessTokenExpiresAt: Date.parse("2020-01-01T00:00:00Z"),
      updatedAt: "2020-01-01T00:00:00.000Z",
    });
    const app = createApp({
      env: testEnv(),
      fetchImpl: google.fetchImpl,
      repository,
      now: () => Date.parse("2026-12-09T12:00:00Z"),
    });
    await callTool(app, "get_picker_session", { sessionId: "sess-1" });
    const tokenCall = google.calls.find((call) => call.url.includes("oauth2.googleapis.com/token"));
    const refreshed = new URLSearchParams(tokenCall?.body ?? "");
    assert.equal(refreshed.get("grant_type"), "refresh_token");
    assert.equal(refreshed.get("refresh_token"), "refresh-already-saved");
    const sessionCall = google.calls.find((call) => call.url.includes("/sessions/sess-1"));
    assert.equal(sessionCall?.authorization, "Bearer access-123");

    const dead = createApp({
      env: testEnv(),
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes("oauth2.googleapis.com/token")) {
          return Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 });
        }
        return google.fetchImpl(input, init);
      },
      repository: memoryRepository({
        refreshToken: "refresh-already-saved",
        accessTokenExpiresAt: 0,
        updatedAt: "2020-01-01T00:00:00.000Z",
      }),
      now: () => Date.parse("2026-12-09T12:00:00Z"),
    });
    const failed = await callTool(dead, "create_picker_session");
    assert.equal(failed.result?.isError, true);
    assert.match(toolText(failed), /7 days/);
  });

  it("tells the assistant to wait when Google says picking is not finished", async () => {
    const { app } = connectedApp();
    const result = await callTool(app, "list_picked_media", { sessionId: "waiting" });
    assert.equal(result.result?.isError, true);
    assert.match(toolText(result), /FAILED_PRECONDITION/);
  });

  it("tells the owner to connect Google before a session can be created", async () => {
    const google = createGoogleMock();
    const app = createApp({
      env: testEnv(),
      fetchImpl: google.fetchImpl,
      repository: memoryRepository(null),
    });
    const result = await callTool(app, "create_picker_session");
    assert.equal(result.result?.isError, true);
    assert.match(toolText(result), /not connected/i);
    assert.equal(google.calls.length, 0);
  });
});

describe("Google OAuth", () => {
  it("sends the owner to Google with the picker scope and stores the refresh token encrypted", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "photos-oauth-"));
    try {
      const google = createGoogleMock();
      const app = createApp({
        env: testEnv({ TOKEN_STORE_PATH: path.join(dir, "token.json") }),
        fetchImpl: google.fetchImpl,
        now: () => Date.parse("2026-12-09T12:00:00Z"),
      });
      const form = await app.request("/auth/login");
      assert.equal(form.status, 200);
      assert.match(await form.text(), /https:\/\/photos\.example\.com\/auth\/callback/);

      const denied = await app.request("/auth/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "key=not-the-key",
      });
      assert.equal(denied.status, 401);

      const login = await app.request("/auth/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `key=${encodeURIComponent(TEST_KEY)}`,
      });
      assert.equal(login.status, 302);
      const location = new URL(login.headers.get("location") ?? "");
      assert.equal(location.origin + location.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
      assert.equal(location.searchParams.get("scope"), PHOTOS_PICKER_SCOPE);
      assert.equal(location.searchParams.get("access_type"), "offline");
      assert.equal(location.searchParams.get("prompt"), "consent");
      assert.equal(location.searchParams.get("redirect_uri"), "https://photos.example.com/auth/callback");
      assert.equal(location.searchParams.get("client_id"), "client-id.apps.googleusercontent.com");
      assert.equal(location.searchParams.has("client_secret"), false);
      const state = location.searchParams.get("state");
      assert.ok(state);

      const bad = await app.request("/auth/callback?code=abc&state=nope");
      assert.equal(bad.status, 400);

      const callback = await app.request(`/auth/callback?code=auth-code&state=${encodeURIComponent(state!)}`);
      assert.equal(callback.status, 200);
      const html = await callback.text();
      assert.match(html, /Google Photos is connected/);
      assert.equal(html.includes("refresh-from-google-secret"), false);
      const exchange = google.calls.find((call) => call.url.includes("oauth2.googleapis.com/token"));
      const exchanged = new URLSearchParams(exchange?.body ?? "");
      assert.equal(exchanged.get("code"), "auth-code");
      assert.equal(exchanged.get("grant_type"), "authorization_code");
      assert.equal(exchanged.get("redirect_uri"), "https://photos.example.com/auth/callback");
      const stored = await readFile(path.join(dir, "token.json"), "utf8");
      assert.equal(stored.includes("refresh-from-google-secret"), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shows the refresh token once when Vercel has nowhere durable to store it", async () => {
    const google = createGoogleMock();
    const app = createApp({
      env: testEnv({ VERCEL: "1" }),
      fetchImpl: google.fetchImpl,
      now: () => Date.parse("2026-12-09T12:00:00Z"),
    });
    const login = await app.request("/auth/login?key=" + encodeURIComponent(TEST_KEY));
    const state = new URL(login.headers.get("location") ?? "").searchParams.get("state");
    const callback = await app.request(`/auth/callback?code=auth-code&state=${encodeURIComponent(state ?? "")}`);
    const html = await callback.text();
    assert.match(html, /GOOGLE_REFRESH_TOKEN/);
    assert.match(html, /refresh-from-google-secret/);
  });
});

describe("legacy detector", () => {
  it("is still in the repository", async () => {
    const { access } = await import("node:fs/promises");
    await access("legacy/duplicate_detector.py");
    await access("legacy/google_auth.py");
    await access("legacy/dropbox_auth.py");
    await access("legacy/requirements.txt");
    await access("legacy/SETUP_GUIDE.md");
    await access("legacy/README.md");
  });
});
