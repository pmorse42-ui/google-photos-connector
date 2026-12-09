/** Scope that can create picker sessions and read only the items the owner picks. */
export const PHOTOS_PICKER_SCOPE =
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";

export const PICKER_API = "https://photospicker.googleapis.com/v1";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Full-resolution bytes returned inside an MCP tool result. Larger files use the proxy URL. */
export const INLINE_MEDIA_BYTES = 1_200_000;

export const DEFAULT_MEDIA_URL_TTL_SECONDS = 900;

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export const SERVER_NAME = "google-photos-connector";

export const SERVER_VERSION = "1.0.0";

export const MIN_SECRET_LENGTH = 16;
