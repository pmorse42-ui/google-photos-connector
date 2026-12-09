# Google Photos connector

This is a private connector for one person's Google Photos library. An assistant can ask you to pick photos or videos, then download the ones you picked. It cannot scroll through or search the whole library. Nothing in this connector deletes photos.

You will end up with an HTTPS address such as `https://my-photos-connector.vercel.app/mcp`. That address is what you add to Cursor, Claude, or another assistant that supports a remote MCP connector.

## Why the old library read does not work

Google's [authorization page](https://developers.google.com/photos/overview/authorization) says the Library API scopes `photoslibrary.readonly`, `photoslibrary.sharing`, and `photoslibrary` were removed on March 31, 2025. The [April 1, 2025 release notes](https://developers.google.com/photos/support/release-notes) record that change taking effect. Those scopes used to let an app list an entire Google Photos library. They no longer do. Requests that still send them are rejected.

The supported way to let an app see photos that already exist is the [Google Photos Picker API](https://developers.google.com/photos/picker/guides/get-started-picker). The only scope this connector requests is:

`https://www.googleapis.com/auth/photospicker.mediaitems.readonly`

The flow, from Google's guide, is:

1. The connector creates a session and gets a `pickerUri`.
2. You open that link on a phone or a computer, signed in as the Google account that owns the photos. For a web app, `/autoclose` is added to the link so the tab closes when you finish. The link cannot be opened inside an iframe.
3. The connector checks the session until `mediaItemsSet` is true.
4. It lists the items you picked and downloads each file. Photos use the media `baseUrl` plus `=d`. Videos use `baseUrl` plus `=dv`. Every download sends your OAuth access token in the `Authorization` header. Base URLs last about 60 minutes.

The old duplicate detector is still in [`legacy/`](legacy/README.md). It was not deleted. It still moves Google Drive duplicates to the trash. Leave it alone unless that is what you mean to run.

## What you need

- The Google account that owns the photos.
- A [Vercel](https://vercel.com) account. The free Hobby plan is enough.
- This repository on GitHub, so Vercel can deploy it.
- Optional: an Upstash Redis database from the Vercel Marketplace, so the connector can remember the Google login. If you skip it, you paste a refresh token into a Vercel environment variable instead.

You do not need to publish the Google app or pass Google's verification review to use this yourself.

## 1. Create a Google Cloud project

1. Open [Google Cloud Console](https://console.cloud.google.com/).
2. Select the project menu, then **New project**.
3. Name it something you will recognize, such as `My Photos Connector`, and create it.
4. Make sure that project is selected before the next steps.

## 2. Turn on the Photos Picker API

1. In the console menu, open **APIs & Services**, then **Library**.
2. Search for `Photos Picker API`.
3. Open **Photos Picker API** and click **Enable**.

Enable that API specifically. Two nearby names are the wrong product:

- **Google Picker API** is a different API. Do not use it for this connector.
- **Photos Library API** is the old library API. This connector does not call it.

## 3. Choose the public address first

The Google login redirect must be an exact address. Pick the Vercel project name now so you know that address before you create the Google login client.

If the Vercel project will be named `my-photos-connector`, the addresses are:

- Site: `https://my-photos-connector.vercel.app`
- Google redirect URI: `https://my-photos-connector.vercel.app/auth/callback`
- Connector URL: `https://my-photos-connector.vercel.app/mcp`

Use your real project name in place of `my-photos-connector`. There is no trailing slash.

If you also want to try it on your own computer, add this second redirect URI later:

`http://localhost:3000/auth/callback`

## 4. Configure the OAuth consent screen

Google's current console calls this the Google Auth platform. Older consoles still say "OAuth consent screen". The fields are the same.

1. Open **Google Auth platform**, or **APIs & Services → OAuth consent screen**.
2. If it says the platform is not configured, click **Get started**.
3. App name: `My Photos Connector` (or any name you will recognize on the warning screen).
4. User support email: your email.
5. Audience: **External** if this is a personal Gmail account. Use **Internal** only when the Google account is inside a Google Workspace organization and you want to limit the app to that organization.
6. Save, then open **Audience** (or the Testing section). Set the publishing status to **Testing**.
7. Under **Test users**, add the Gmail address that owns the photos. Only test users can sign in while the app is in Testing.
8. Open **Data Access** (or Scopes) and add this scope. If it is not in the list, paste it into the manual scope field:

   `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`

9. Save.

Leave the app in Testing. You do not need to click Publish. A published app that uses this scope has to go through Google's verification review. Testing mode is the right choice for one owner.

Google expires refresh tokens for Testing apps after 7 days. When the tools say the Google login expired, open `/auth/login` and connect again. That is expected.

## 5. Create a Web OAuth client

1. Open **APIs & Services → Credentials**.
2. Click **Create credentials → OAuth client ID**.
3. Application type: **Web application**.
4. Name: `Photos connector web`.
5. Authorized redirect URIs. Add the production callback, and the local one if you will use `npm run dev`:

   - `https://my-photos-connector.vercel.app/auth/callback`
   - `http://localhost:3000/auth/callback`

6. Create the client.
7. Copy the **Client ID** and **Client secret**. You will paste them into Vercel in the next step. Do not commit them to git.

The redirect URI must match character for character: `https`, no trailing slash, path `/auth/callback`.

## 6. Create the two secrets

On your computer, in a terminal:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Run that twice. The first value is `MCP_API_KEY`. The second is `TOKEN_ENCRYPTION_KEY`. They must be different. Each one should be a long random string. Write them down in a password manager. You will paste `MCP_API_KEY` into the assistant later. Anyone who has it can ask the connector to start a picker session and download photos you have picked.

## 7. Deploy to Vercel

1. In Vercel, click **Add New → Project** and import this GitHub repository.
2. Framework preset: **Hono**. Vercel reads `vercel.json` and `src/index.ts`. The project root is the repository root, not `legacy/`.
3. Open **Environment Variables** and add the variables below for Production (and Preview, if you use preview deployments).
4. Deploy.
5. Open `https://YOUR-PROJECT.vercel.app/`. You should see JSON that includes `mcpEndpoint` and `authLogin`. If the host name is different from the one you put in Google, update `PUBLIC_BASE_URL`, update the redirect URI in Google Cloud, and redeploy.

Environment variables are applied on the next deployment. After you change them, open the latest deployment and choose **Redeploy**.

### Environment variables

| Name | Required | What to put |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | Yes | Client ID from step 5. |
| `GOOGLE_CLIENT_SECRET` | Yes | Client secret from step 5. |
| `MCP_API_KEY` | Yes | First random string from step 6. At least 16 characters. |
| `PUBLIC_BASE_URL` | Yes in production | Origin only, such as `https://my-photos-connector.vercel.app`. No trailing slash. |
| `TOKEN_ENCRYPTION_KEY` | Yes if you use Upstash or local file storage | Second random string from step 6. |
| `UPSTASH_REDIS_REST_URL` | One storage option | From Upstash or Vercel KV. `KV_REST_API_URL` is accepted as the same value. |
| `UPSTASH_REDIS_REST_TOKEN` | One storage option | From Upstash or Vercel KV. `KV_REST_API_TOKEN` is accepted as the same value. |
| `GOOGLE_REFRESH_TOKEN` | The other storage option | Leave empty until step 8 if you are not using Upstash. |

Do not set a real secret in `.env.example`. Copy that file to `.env` only on your own computer. `.env` is gitignored.

### Remembering the Google login

Pick one place to keep the refresh token. The connector never stores it in a cookie.

**Upstash (best on Vercel).** In the Vercel project, open **Storage** or **Marketplace**, create an **Upstash Redis** database (older screens say KV), and connect it to this project. Vercel adds the REST URL and token. Set `TOKEN_ENCRYPTION_KEY` as well. The connector encrypts the refresh token with AES-256-GCM before writing it to Redis. After you connect Google, the success page does not show the token.

**Environment variable (no database).** Skip the Upstash variables. Finish step 8. The success page shows the refresh token once. Copy it into `GOOGLE_REFRESH_TOKEN`, save, and redeploy. Close that browser tab. Vercel encrypts environment variables at rest, so `TOKEN_ENCRYPTION_KEY` is optional for this option. The token is only in memory until you redeploy with `GOOGLE_REFRESH_TOKEN`, so do not skip the redeploy.

On your own computer, with neither Upstash nor `GOOGLE_REFRESH_TOKEN`, the connector writes an encrypted file at `.data/owner-token.json`. That file is gitignored. It is not used on Vercel, because a Vercel function's disk does not keep files.

## 8. Connect your Google account

1. Open `https://YOUR-PROJECT.vercel.app/auth/login`.
2. The page shows the redirect URI and the MCP URL. Confirm the redirect URI is the one you entered in Google Cloud.
3. Paste `MCP_API_KEY` into the form and click **Connect Google Photos**. The form is safer than putting the key in the address bar, because the address bar is saved in browser history. `?key=` also works if you need it.
4. Google shows an "unverified app" warning. That is expected in Testing mode. Click **Advanced**, then **Go to My Photos Connector (unsafe)**. You are granting your own app access to the photos you pick, not to the whole library.
5. Sign in as the test user you added, and approve the Photos Picker scope.
6. You should land on a page that says the account is connected, or a page that asks you to copy `GOOGLE_REFRESH_TOKEN`. If you see the token, follow the environment-variable option above and redeploy before continuing.

The Google account you use here is the only account this connector can read. Picker links have to be opened in a browser where that same account is signed in.

## 9. Add the connector to an assistant

The connector URL is:

`https://YOUR-PROJECT.vercel.app/mcp`

Every request to that URL must send:

`Authorization: Bearer YOUR_MCP_API_KEY`

### Cursor

In Cursor, open **Settings → MCP → Add new MCP server**. Choose a remote or streamable HTTP server. Set the URL to the connector URL. Add a header named `Authorization` with the value `Bearer YOUR_MCP_API_KEY` (the word `Bearer`, a space, then the key).

Or put this in your Cursor MCP config. Do not commit the file. `.cursor/mcp.json` is gitignored in this repo.

```json
{
  "mcpServers": {
    "google-photos": {
      "url": "https://YOUR-PROJECT.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_API_KEY"
      }
    }
  }
}
```

### Claude and other clients

In Claude, add a custom connector and paste the same HTTPS URL. Put the bearer token in the connector's header or API key field, using the format the client asks for. Any client that speaks MCP over Streamable HTTP can use this URL. The server accepts the current MCP revision and the previous Streamable HTTP revision. It does not keep an MCP session between requests, which is what a Vercel function can host.

Use the production `https://` URL. A preview deployment URL changes, and `http://localhost` only works for an assistant running on the same computer as `npm run dev`.

## 10. Pick some photos

Ask the assistant something like:

> Use the Google Photos connector. Start a picker session, give me the link, and wait. After I say I have finished picking, list what I picked and download the first photo.

The assistant should:

1. Call `create_picker_session` and give you the `pickerUri`.
2. Wait while you open it, pick photos or videos, and confirm.
3. Call `get_picker_session` until `mediaItemsSet` is true.
4. Call `list_picked_media`, then `download_media` for the items you want.
5. Call `delete_picker_session` when it is done. Google asks apps to delete sessions so they stay under the session limit. Download first. A deleted session cannot be listed or downloaded.

## Tools

| Tool | What it does |
| --- | --- |
| `create_picker_session` | Creates a session. Returns `sessionId` and `pickerUri` with `/autoclose` already added. Optional `maxItemCount` (1–2000). |
| `get_picker_session` | Returns `mediaItemsSet` plus Google's recommended `pollInterval` and `timeoutIn`. |
| `list_picked_media` | Returns `id`, `filename`, `mimeType`, `createTime`, `width`, `height`, and a short-lived `proxyDownloadUrl`. Use `pageToken` when `nextPageToken` is present. |
| `download_media` | Downloads one item at full resolution. Photos use `=d`. Videos use `=dv`. A small photo is also returned as an MCP image. A small video is returned as an embedded resource. Every success includes a signed proxy URL. |
| `delete_picker_session` | Deletes the session. |

The proxy URL looks like `https://YOUR-PROJECT.vercel.app/media/...`. It is signed and expires after 15 minutes (`MEDIA_URL_TTL_SECONDS`, allowed range 30–3600). The assistant can `curl` that URL without the MCP API key. Treat the URL as a secret until it expires. The connector fetches a fresh Google base URL when the link is opened, then streams the bytes. It will not follow a redirect to a host outside Google.

Files larger than about 1.2 MB are not pasted into the tool result, because an MCP message has to stay small. Use the proxy URL for those. Vercel caps a normal function body at 4.5 MB, but a streamed response is not subject to that cap. A very large video still has to finish within the function time limit, which is 5 minutes on the default plan.

Videos that Google is still processing (`PROCESSING` or `FAILED`) are not downloaded. Wait until the status is `READY`.

## Run it on your computer

Node.js 20 or newer:

```bash
npm install
cp .env.example .env
```

Edit `.env` with the client id, client secret, `MCP_API_KEY`, `TOKEN_ENCRYPTION_KEY`, and:

```bash
PUBLIC_BASE_URL=http://localhost:3000
```

Then:

```bash
npm run dev
```

Open `http://localhost:3000/auth/login`. The local encrypted token file is `.data/owner-token.json`.

Check the mocked tools without Google credentials:

```bash
npm test
npm run smoke
```

`npm test` runs the unit and HTTP tests. `npm run smoke` walks the five tools against mocked Google responses and prints one line per step. Neither command contacts Google or Vercel.

## Troubleshooting

**`redirect_uri_mismatch`.** The redirect URI in Google Cloud is not exactly `PUBLIC_BASE_URL` plus `/auth/callback`. Fix one of them so they match, then start at `/auth/login` again.

**Google says the app is unverified.** Expected in Testing mode. Use Advanced → Go to the app. The signed-in user must be listed as a test user.

**The tools say Google Photos is not connected.** Finish `/auth/login`. If the success page showed a refresh token, put it in `GOOGLE_REFRESH_TOKEN` and redeploy.

**The tools say the login expired or was revoked.** Testing-mode refresh tokens last 7 days, and you can also revoke the app at [Google Account permissions](https://myaccount.google.com/permissions). Connect again at `/auth/login`.

**`list_picked_media` returns FAILED_PRECONDITION.** You have not finished picking. Call `get_picker_session` until `mediaItemsSet` is true.

**The picker link does nothing.** Open it in a normal browser tab, not an iframe, while signed in as the same Google account that approved the connector.

**MCP calls return 401.** The `Authorization` header is missing or is not `Bearer` plus the exact `MCP_API_KEY`.

**A download link returns 403.** It expired or was edited. Call `download_media` again. Also download before deleting the session. Google base URLs themselves last about 60 minutes.

**Upstash errors on login.** `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, and `TOKEN_ENCRYPTION_KEY` all have to be set. Redeploy after connecting the database.

## Layout

```text
src/index.ts          Vercel entry. Exports the Hono app.
src/http.ts           /mcp, /auth/login, /auth/callback, /media/:token
src/tools.ts          The five MCP tools
src/google.ts         Picker API, OAuth refresh, =d / =dv downloads
src/token-store.ts    Encrypted Upstash, encrypted local file, or GOOGLE_REFRESH_TOKEN
legacy/               Old duplicate detector. Unchanged. It can trash Drive files.
```

Vercel hosts this as a Hono app on Fluid Compute. `vercel.json` selects that framework. There is no separate build step.
