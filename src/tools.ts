import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DEFAULT_MEDIA_URL_TTL_SECONDS } from "./constants.js";
import { signPayload } from "./crypto.js";
import {
  createPickerSession,
  deletePickerSession,
  downloadItemBytes,
  findMediaItem,
  getPickerSession,
  isVideoItem,
  listMediaItems,
  safeFilename,
  withAutoclose,
} from "./google.js";
import type { GoogleClientOptions, PickedMediaItem } from "./google.js";
import { PublicError } from "./token-store.js";

export interface ToolContext extends GoogleClientOptions {
  baseUrl: string;
  apiKey: string;
}

const sessionId = z.string().trim().min(1).max(512).describe("Session id from create_picker_session.");
const mediaId = z.string().trim().min(1).max(512).describe("Media item id from list_picked_media.");

function toolError(error: unknown): CallToolResult {
  if (!(error instanceof PublicError)) {
    console.error(error instanceof Error ? error.message : error);
  }
  const message = error instanceof PublicError
    ? error.message
    : "The connector hit an unexpected error. Check the server logs for this request.";
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function run(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return toolError(error);
  }
}

export function mediaTokenTtlSeconds(env: NodeJS.ProcessEnv): number {
  const parsed = Number(env.MEDIA_URL_TTL_SECONDS ?? DEFAULT_MEDIA_URL_TTL_SECONDS);
  if (!Number.isFinite(parsed) || parsed < 30 || parsed > 3600) return DEFAULT_MEDIA_URL_TTL_SECONDS;
  return Math.floor(parsed);
}

export function signMediaToken(ctx: ToolContext, session: string, media: string): { token: string; expiresAt: string } {
  const ttlMs = mediaTokenTtlSeconds(ctx.env) * 1000;
  const exp = (ctx.now ?? Date.now)() + ttlMs;
  const token = signPayload({ sessionId: session, mediaId: media, exp }, ctx.apiKey, "media");
  return { token, expiresAt: new Date(exp).toISOString() };
}

export function proxyDownloadUrl(ctx: ToolContext, session: string, media: string): { url: string; expiresAt: string } {
  const signed = signMediaToken(ctx, session, media);
  const base = ctx.baseUrl.replace(/\/$/, "");
  return { url: `${base}/media/${signed.token}`, expiresAt: signed.expiresAt };
}

export interface ListedMedia {
  id: string;
  filename: string;
  mimeType: string;
  createTime: string | null;
  width: number | null;
  height: number | null;
  type: string;
  videoProcessingStatus: string | null;
  proxyDownloadUrl: string;
  proxyExpiresAt: string;
}

export function toListedMedia(ctx: ToolContext, session: string, item: PickedMediaItem): ListedMedia {
  const link = proxyDownloadUrl(ctx, session, item.id);
  const meta = item.mediaFile?.mediaFileMetadata;
  return {
    id: item.id,
    filename: item.mediaFile?.filename ?? "",
    mimeType: item.mediaFile?.mimeType ?? "",
    createTime: item.createTime ?? null,
    width: meta?.width ?? null,
    height: meta?.height ?? null,
    type: item.type ?? "TYPE_UNSPECIFIED",
    videoProcessingStatus: meta?.videoMetadata?.processingStatus ?? null,
    proxyDownloadUrl: link.url,
    proxyExpiresAt: link.expiresAt,
  };
}

export function registerPhotoTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "create_picker_session",
    {
      title: "Create a Google Photos picker session",
      description:
        "Create a Google Photos Picker session so the owner can choose photos and videos. " +
        "This does not read the whole library. Returns pickerUri (already suffixed with /autoclose) and sessionId. " +
        "Tell the owner to open pickerUri on their phone or computer, sign in with the same Google account, pick items, and confirm. " +
        "The picker cannot be embedded in an iframe. After they finish, call get_picker_session.",
      inputSchema: z.object({
        maxItemCount: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .optional()
          .describe("Optional cap on how many items the owner can pick. Google's default is 2000."),
      }),
    },
    async ({ maxItemCount }) =>
      run(async () => {
        const session = await createPickerSession(ctx, maxItemCount);
        const pickerUri = withAutoclose(session.pickerUri!);
        const payload = {
          sessionId: session.id,
          pickerUri,
          expireTime: session.expireTime ?? null,
          pollingConfig: session.pollingConfig ?? null,
          instruction:
            "Open pickerUri in a browser (phone or desktop), pick the photos or videos, and confirm. Then call get_picker_session with sessionId.",
        };
        return {
          content: [{
            type: "text",
            text: `Open this link and pick the photos or videos to share:\n${pickerUri}\n\n${JSON.stringify(payload, null, 2)}`,
          }],
        };
      }),
  );

  server.registerTool(
    "get_picker_session",
    {
      title: "Check a picker session",
      description:
        "Poll a picker session. mediaItemsSet is true only after the owner finishes picking. " +
        "If it is false, wait for pollingConfig.pollInterval and call this tool again. Stop if pollingConfig.timeoutIn elapses. " +
        "Do not call list_picked_media until mediaItemsSet is true.",
      inputSchema: z.object({ sessionId }),
    },
    async ({ sessionId: id }) =>
      run(async () => {
        const session = await getPickerSession(ctx, id);
        const ready = session.mediaItemsSet === true;
        const payload = {
          sessionId: session.id || id,
          mediaItemsSet: ready,
          expireTime: session.expireTime ?? null,
          pollingConfig: session.pollingConfig ?? null,
          nextStep: ready
            ? "Call list_picked_media with this sessionId."
            : "The owner has not finished picking. Wait for pollInterval, then call get_picker_session again.",
        };
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
      }),
  );

  server.registerTool(
    "list_picked_media",
    {
      title: "List photos and videos the owner picked",
      description:
        "List media items the owner selected in a picker session. Each item includes id, filename, mimeType, createTime, width, height, and a short-lived proxyDownloadUrl. " +
        "The proxy URL is full resolution and can be fetched with curl before proxyExpiresAt. Pass pageToken back to read the next page. " +
        "Google returns FAILED_PRECONDITION if the owner has not finished picking yet.",
      inputSchema: z.object({
        sessionId,
        pageSize: z.number().int().min(1).max(100).optional().describe("Page size, 1 to 100. Default is Google's 50."),
        pageToken: z.string().min(1).max(4096).optional().describe("nextPageToken from the previous page."),
      }),
    },
    async ({ sessionId: id, pageSize, pageToken }) =>
      run(async () => {
        const listed = await listMediaItems(ctx, id, pageSize, pageToken);
        const items = listed.mediaItems.map((item) => toListedMedia(ctx, id, item));
        const payload = {
          sessionId: id,
          items,
          nextPageToken: listed.nextPageToken ?? null,
        };
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
      }),
  );

  server.registerTool(
    "download_media",
    {
      title: "Download one picked photo or video",
      description:
        "Download one picked item at full resolution. Photos are fetched with baseUrl + '=d'. Videos are fetched with baseUrl + '=dv'. " +
        "The Google request includes the owner's OAuth bearer token. Small photos are returned as MCP image content, and small videos as an embedded resource. " +
        "Every successful call also returns a temporary signed proxy URL the assistant can curl. The proxy URL does not need the MCP API key. " +
        "Large files are not inlined; use the proxy URL. Download before calling delete_picker_session.",
      inputSchema: z.object({ sessionId, mediaId }),
    },
    async ({ sessionId: id, mediaId: itemId }) =>
      run(async () => {
        const item = await findMediaItem(ctx, id, itemId);
        const video = isVideoItem(item);
        const downloaded = await downloadItemBytes(ctx, item);
        const link = proxyDownloadUrl(ctx, id, item.id);
        const summary = {
          id: item.id,
          filename: safeFilename(downloaded.filename),
          mimeType: downloaded.mimeType,
          type: item.type ?? (video ? "VIDEO" : "PHOTO"),
          byteSize: downloaded.size,
          delivery: downloaded.bytes
            ? (video ? "inline-resource-and-proxy-url" : "inline-image-and-proxy-url")
            : "proxy-url",
          proxyDownloadUrl: link.url,
          proxyExpiresAt: link.expiresAt,
          downloadParameter: video ? "=dv" : "=d",
          note: downloaded.bytes
            ? "Full-resolution bytes are included, and the proxy URL serves the same full-resolution file until it expires."
            : "The file is larger than the inline limit. curl proxyDownloadUrl for the full-resolution file before it expires.",
        };
        const content: CallToolResult["content"] = [
          { type: "text", text: JSON.stringify(summary, null, 2) },
          {
            type: "resource_link",
            uri: link.url,
            name: safeFilename(downloaded.filename),
            mimeType: downloaded.mimeType,
            description: "Temporary full-resolution download. curl this URL before it expires.",
          },
        ];
        if (downloaded.bytes && !video && downloaded.mimeType.startsWith("image/")) {
          content.push({
            type: "image",
            data: downloaded.bytes.toString("base64"),
            mimeType: downloaded.mimeType,
          });
        } else if (downloaded.bytes) {
          content.push({
            type: "resource",
            resource: {
              uri: `google-photos://${encodeURIComponent(item.id)}`,
              mimeType: downloaded.mimeType,
              blob: downloaded.bytes.toString("base64"),
            },
          });
        }
        return { content };
      }),
  );

  server.registerTool(
    "delete_picker_session",
    {
      title: "Delete a picker session",
      description:
        "Delete a picker session after the picked media has been downloaded. Google recommends deleting sessions to stay inside session limits. " +
        "Listing or downloading from this session will fail after deletion.",
      inputSchema: z.object({ sessionId }),
    },
    async ({ sessionId: id }) =>
      run(async () => {
        await deletePickerSession(ctx, id);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              sessionId: id,
              deleted: true,
              note: "The session is deleted. Create a new session to pick more photos.",
            }, null, 2),
          }],
        };
      }),
  );
}
