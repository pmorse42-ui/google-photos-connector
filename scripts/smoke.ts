/**
 * Local smoke test with mocked Google responses. No network and no secrets.
 * Run: npm run smoke
 */
import assert from "node:assert/strict";
import { createApp } from "../src/http.js";
import { memoryRepository } from "../src/token-store.js";
import { callTool, createGoogleMock, rpc, testEnv, toolText } from "../tests/mcp.js";

const google = createGoogleMock();
const app = createApp({
  env: testEnv(),
  fetchImpl: google.fetchImpl,
  now: () => Date.parse("2026-12-09T12:00:00Z"),
  repository: memoryRepository({
    refreshToken: "refresh-already-saved",
    accessToken: "access-123",
    accessTokenExpiresAt: Date.parse("2026-12-09T13:00:00Z"),
    updatedAt: "2026-12-09T00:00:00.000Z",
  }),
});

const unauthenticated = await rpc(app, null, "tools/list");
assert.equal(unauthenticated.status, 401);
console.log("smoke: MCP requests without the bearer token are rejected");

function parseToolJson(text: string): any {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error(`Tool result was not JSON:\n${text}`);
  return JSON.parse(text.slice(start, end + 1));
}

const created = parseToolJson(toolText(await callTool(app, "create_picker_session")));
assert.match(created.pickerUri, /\/autoclose\?hl=en$/);
console.log("smoke: create_picker_session returned", created.pickerUri);

const session = parseToolJson(toolText(await callTool(app, "get_picker_session", { sessionId: created.sessionId })));
assert.equal(session.mediaItemsSet, true);
console.log("smoke: get_picker_session mediaItemsSet=true");

const listed = parseToolJson(toolText(await callTool(app, "list_picked_media", { sessionId: created.sessionId })));
assert.equal(listed.items.length, 2);
assert.equal(listed.items[0].filename, "vacation.jpg");
assert.equal(listed.items[0].width, 4000);
console.log("smoke: list_picked_media returned", listed.items.map((item: { filename: string }) => item.filename).join(", "));

const photo = parseToolJson(toolText(await callTool(app, "download_media", { sessionId: "sess-1", mediaId: "photo-1" })));
assert.equal(photo.downloadParameter, "=d");
const photoResponse = await app.request(new URL(photo.proxyDownloadUrl).pathname);
assert.equal(photoResponse.status, 200);
assert.equal(await photoResponse.text(), "jpeg-bytes");
console.log("smoke: download_media photo used =d and the proxy returned the bytes");

const video = parseToolJson(toolText(await callTool(app, "download_media", { sessionId: "sess-1", mediaId: "video-1" })));
assert.equal(video.downloadParameter, "=dv");
console.log("smoke: download_media video used =dv");

const deleted = parseToolJson(toolText(await callTool(app, "delete_picker_session", { sessionId: "sess-1" })));
assert.equal(deleted.deleted, true);
console.log("smoke: delete_picker_session removed the session");

const photoCall = google.calls.find((call) => call.url.includes("photo-bytes"));
const videoCall = google.calls.find((call) => call.url.includes("video-bytes"));
assert.equal(photoCall?.authorization, "Bearer access-123");
assert.equal(videoCall?.authorization, "Bearer access-123");
console.log("smoke: Google downloads sent the OAuth bearer token");
console.log("smoke: ok");
