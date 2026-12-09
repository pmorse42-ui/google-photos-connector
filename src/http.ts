import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import type { Context } from "hono";
import {
  GOOGLE_AUTH_URL,
  MIN_SECRET_LENGTH,
  OAUTH_STATE_TTL_MS,
  PHOTOS_PICKER_SCOPE,
  SERVER_NAME,
  SERVER_VERSION,
} from "./constants.js";
import { bearerMatches, safeEqual, signPayload, verifyPayload } from "./crypto.js";
import { authorizedGet, exchangeAuthCode, findMediaItem, fullDownloadUrl, getAccessToken, isVideoItem, safeFilename } from "./google.js";
import { escapeHtml, page } from "./html.js";
import { createRepository, PublicError } from "./token-store.js";
import type { StoredTokens, TokenRepository } from "./token-store.js";
import { registerPhotoTools } from "./tools.js";
import type { ToolContext } from "./tools.js";

export interface AppDeps {
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  repository?: TokenRepository;
}

interface OAuthState {
  exp: number;
  nonce: string;
}

interface MediaTicket {
  sessionId: string;
  mediaId: string;
  exp: number;
}

function apiKey(env: NodeJS.ProcessEnv): string | null {
  const key = env.MCP_API_KEY?.trim() ?? "";
  if (key.length < MIN_SECRET_LENGTH) return null;
  return key;
}

export function publicBaseUrl(request: Request, env: NodeJS.ProcessEnv): string {
  const configured = env.PUBLIC_BASE_URL?.trim();
  if (configured) return configured.replace(/\/$/, "");
  const url = new URL(request.url);
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
    || request.headers.get("host")
    || url.host;
  return `${proto}://${host}`;
}

function redirectUri(base: string): string {
  return `${base}/auth/callback`;
}

function googleConfigured(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
}

function repositoryFor(deps: AppDeps): TokenRepository {
  return deps.repository ?? createRepository(deps.env, deps.fetchImpl ?? fetch);
}

function html(c: { header: (name: string, value: string) => void }, title: string, body: string, status = 200): Response {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  return new Response(page(title, body), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function loginForm(base: string, error?: string): string {
  const uri = redirectUri(base);
  return `
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
    <p>This connects <strong>your</strong> Google Photos account. The assistant can only download photos and videos you pick. It cannot browse the whole library.</p>
    <p>Register this exact redirect URI on the Google OAuth client:</p>
    <code class="uri">${escapeHtml(uri)}</code>
    <p>The MCP connector URL is:</p>
    <code class="uri">${escapeHtml(`${base}/mcp`)}</code>
    <form method="post" action="/auth/login">
      <label for="key">MCP API key</label>
      <input id="key" name="key" type="password" autocomplete="off" required />
      <button type="submit">Connect Google Photos</button>
    </form>
  `;
}

function authUrl(base: string, env: NodeJS.ProcessEnv, key: string, now: number): string {
  const state = signPayload(
    { exp: now + OAUTH_STATE_TTL_MS, nonce: crypto.randomUUID() } satisfies OAuthState,
    key,
    "oauth-state",
  );
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID!.trim());
  url.searchParams.set("redirect_uri", redirectUri(base));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", PHOTOS_PICKER_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", state);
  return url.toString();
}

async function presentedKey(c: Context): Promise<string | null> {
  const header = c.req.header("authorization");
  const match = header ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null;
  if (match?.[1]) return match[1];
  const query = c.req.query("key");
  if (query) return query;
  if (c.req.method === "POST") {
    const body = await c.req.parseBody();
    const value = body.key;
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function keyIsValid(presented: string, key: string): boolean {
  return safeEqual(presented, key);
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;

  const mcp = createMcpHandler((ctx) => {
    const request = ctx.requestInfo;
    const baseUrl = request ? publicBaseUrl(request, deps.env) : (deps.env.PUBLIC_BASE_URL?.trim().replace(/\/$/, "") ?? "");
    const key = apiKey(deps.env);
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      {
        instructions:
          "Google Photos access is pick-only. Call create_picker_session, ask the owner to open pickerUri, then get_picker_session until mediaItemsSet is true. " +
          "list_picked_media and download_media work only for items the owner picked. Photos download with =d and videos with =dv. " +
          "Delete the session with delete_picker_session after downloads finish.",
      },
    );
    if (key) {
      const toolCtx: ToolContext = {
        env: deps.env,
        fetchImpl,
        now,
        repository: repositoryFor(deps),
        baseUrl,
        apiKey: key,
      };
      registerPhotoTools(server, toolCtx);
    }
    return server;
  }, {});

  app.get("/", (c) => {
    const base = publicBaseUrl(c.req.raw, deps.env);
    return c.json({
      name: SERVER_NAME,
      version: SERVER_VERSION,
      mcpEndpoint: `${base}/mcp`,
      authLogin: `${base}/auth/login`,
      authCallback: redirectUri(base),
      status: "ok",
    });
  });

  app.get("/health", async (c) => {
    const key = apiKey(deps.env);
    const presented = c.req.header("authorization");
    const body: Record<string, unknown> = { ok: true, name: SERVER_NAME };
    if (key && bearerMatches(presented, key)) {
      try {
        const tokens = await repositoryFor(deps).load();
        body.googleConnected = Boolean(tokens?.refreshToken);
      } catch (error) {
        body.googleConnected = false;
        body.tokenStore = error instanceof Error ? error.message : "Token store could not be read.";
      }
    }
    return c.json(body);
  });

  app.get("/auth/login", (c) => {
    const key = apiKey(deps.env);
    const base = publicBaseUrl(c.req.raw, deps.env);
    if (!key) {
      return html(c, "Connector is not configured", `<p class="error">Set MCP_API_KEY to a random string of at least ${MIN_SECRET_LENGTH} characters, then reload this page.</p>`, 503);
    }
    if (!googleConfigured(deps.env)) {
      return html(c, "Google OAuth is not configured", `<p class="error">Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, then reload this page.</p>${loginForm(base)}`, 503);
    }
    const queryKey = c.req.query("key");
    if (queryKey) {
      if (!keyIsValid(queryKey, key)) {
        return html(c, "Connect Google Photos", loginForm(base, "That API key is not correct."), 401);
      }
      c.header("Referrer-Policy", "no-referrer");
      c.header("Cache-Control", "no-store");
      return c.redirect(authUrl(base, deps.env, key, now()), 302);
    }
    const header = c.req.header("authorization");
    if (header && bearerMatches(header, key)) {
      c.header("Referrer-Policy", "no-referrer");
      c.header("Cache-Control", "no-store");
      return c.redirect(authUrl(base, deps.env, key, now()), 302);
    }
    const warning = deps.env.VERCEL === "1" && !deps.env.PUBLIC_BASE_URL?.trim()
      ? `<p class="warn">Set PUBLIC_BASE_URL to your production origin (no trailing slash) so the redirect URI stays stable.</p>`
      : "";
    return html(c, "Connect Google Photos", `${warning}${loginForm(base)}`);
  });

  app.post("/auth/login", async (c) => {
    const key = apiKey(deps.env);
    const base = publicBaseUrl(c.req.raw, deps.env);
    if (!key) {
      return html(c, "Connector is not configured", `<p class="error">Set MCP_API_KEY before connecting Google Photos.</p>`, 503);
    }
    if (!googleConfigured(deps.env)) {
      return html(c, "Google OAuth is not configured", `<p class="error">Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.</p>`, 503);
    }
    const presented = await presentedKey(c);
    if (!presented || !keyIsValid(presented, key)) {
      return html(c, "Connect Google Photos", loginForm(base, "That API key is not correct."), 401);
    }
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    return c.redirect(authUrl(base, deps.env, key, now()), 302);
  });

  app.get("/auth/callback", async (c) => {
    const key = apiKey(deps.env);
    const base = publicBaseUrl(c.req.raw, deps.env);
    if (!key) {
      return html(c, "Connector is not configured", `<p class="error">Set MCP_API_KEY before connecting Google Photos.</p>`, 503);
    }
    const oauthError = c.req.query("error");
    if (oauthError) {
      return html(
        c,
        "Google did not connect",
        `<p class="error">Google returned ${escapeHtml(oauthError)}. ${escapeHtml(c.req.query("error_description") ?? "No photos were connected.")}</p><p><a href="/auth/login">Try again</a></p>`,
        400,
      );
    }
    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!code || !state) {
      return html(c, "Missing Google response", `<p class="error">Google did not return a code and state. Start again at /auth/login.</p>`, 400);
    }
    const parsed = verifyPayload<OAuthState>(state, key, "oauth-state");
    if (!parsed || typeof parsed.exp !== "number" || parsed.exp < now()) {
      return html(c, "Login link expired", `<p class="error">This login attempt is invalid or expired. Start again at /auth/login.</p>`, 400);
    }
    try {
      const tokens = await exchangeAuthCode(deps.env, fetchImpl, code, redirectUri(base));
      if (!tokens.refresh_token || !tokens.access_token) {
        return html(
          c,
          "Google did not return a refresh token",
          `<p class="error">Google did not return a refresh token. Open <a href="https://myaccount.google.com/permissions">Google Account permissions</a>, remove this app, then start again at /auth/login.</p>`,
          400,
        );
      }
      const record: StoredTokens = {
        refreshToken: tokens.refresh_token,
        accessToken: tokens.access_token,
        accessTokenExpiresAt: now() + (tokens.expires_in ?? 3600) * 1000,
        scope: tokens.scope,
        updatedAt: new Date(now()).toISOString(),
      };
      const where = await repositoryFor(deps).save(record);
      if (where === "memory") {
        return html(
          c,
          "Copy the refresh token into Vercel",
          `<p class="warn">This deployment has no Upstash database, so the refresh token cannot be saved on the server. Copy it into the Vercel environment variable <code>GOOGLE_REFRESH_TOKEN</code>, redeploy, and do not share this page.</p>
           <textarea readonly>${escapeHtml(tokens.refresh_token)}</textarea>
           <p>After the redeploy, the connector URL <code>${escapeHtml(`${base}/mcp`)}</code> can use the saved login. You can leave TOKEN_ENCRYPTION_KEY unset when the token lives only in that environment variable. Vercel encrypts environment variables at rest.</p>`,
        );
      }
      return html(
        c,
        "Google Photos is connected",
        `<p>The refresh token is stored encrypted (${escapeHtml(where)}). You can close this tab.</p>
         <p>Add this MCP URL to your assistant and send the MCP API key as a bearer token:</p>
         <code class="uri">${escapeHtml(`${base}/mcp`)}</code>
         <p>Apps left in Google's Testing mode expire this login after 7 days. When that happens, open /auth/login again.</p>`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Google login failed.";
      return html(c, "Google login failed", `<p class="error">${escapeHtml(message)}</p><p><a href="/auth/login">Try again</a></p>`, 400);
    }
  });

  app.get("/media/:token", async (c) => {
    const key = apiKey(deps.env);
    if (!key) return c.json({ error: "Server is not configured." }, 503);
    const token = c.req.param("token");
    const ticket = verifyPayload<MediaTicket>(token, key, "media");
    if (!ticket || ticket.exp < now() || !ticket.sessionId || !ticket.mediaId) {
      return c.json({ error: "This download link is invalid or has expired. Ask the assistant to call download_media again." }, 403);
    }
    try {
      const client = {
        env: deps.env,
        fetchImpl,
        now,
        repository: repositoryFor(deps),
      };
      const item = await findMediaItem(client, ticket.sessionId, ticket.mediaId);
      const base = item.mediaFile?.baseUrl;
      if (!base) throw new PublicError("Google did not return a download URL for this item.");
      const video = isVideoItem(item);
      const access = await getAccessToken(client);
      const upstream = await authorizedGet(fullDownloadUrl(base, video), access, fetchImpl, true);
      if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text();
        return c.json({ error: "Google media download failed", status: upstream.status, detail: detail.slice(0, 300) }, 502);
      }
      const filename = safeFilename(item.mediaFile?.filename || (video ? "video.mp4" : "photo.jpg"));
      const headers = new Headers();
      headers.set("Content-Type", upstream.headers.get("content-type") || (video ? "video/mp4" : "application/octet-stream"));
      headers.set("Content-Disposition", `${video ? "attachment" : "inline"}; filename="${filename}"`);
      headers.set("Cache-Control", "private, no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      const length = upstream.headers.get("content-length");
      if (length) headers.set("Content-Length", length);
      return new Response(upstream.body, { status: 200, headers });
    } catch (error) {
      const message = error instanceof PublicError ? error.message : "Download failed.";
      return c.json({ error: message }, error instanceof PublicError ? 400 : 500);
    }
  });

  app.all("/mcp", async (c) => {
    const key = apiKey(deps.env);
    if (!key) {
      return c.json({ error: "Set MCP_API_KEY to a random string of at least 16 characters." }, 503);
    }
    if (!bearerMatches(c.req.header("authorization"), key)) {
      c.header("WWW-Authenticate", `Bearer realm="${SERVER_NAME}"`);
      return c.json({ error: "Unauthorized. Send Authorization: Bearer <MCP_API_KEY>." }, 401);
    }
    return mcp.fetch(c.req.raw);
  });

  return app;
}
