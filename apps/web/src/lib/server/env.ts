export type FetchImpl = typeof fetch;

let didLoadLocalEnv = false;

const envKeys = [
  "ADMIN_ALLOWED_EMAILS",
  "ADMIN_ALLOWED_SPOTIFY_IDS",

  "ADMIN_SESSION_SECRET",
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",

  "CARTESIA_API_KEY",
  "CARTESIA_VOICE_ID",
  "FIRECRAWL_API_KEY",

  "FLUNCLE_BACKFILL_BEATPORT_CATALOGUE_LIMIT",
  "FLUNCLE_API_TOKEN",

  "FLUNCLE_AGENT_TOKEN",
  "FLUNCLE_SOLITON_AGENT_TOKEN",

  "FOLLOW_DIGEST_TEST_RECIPIENT",
  "FOLLOW_DIGEST_TEST_NOW",

  "RESEND_API_KEY",
  "RESEND_SEGMENT_ID",
  "RESEND_FROM",
  "RESEND_API_URL",
  "POSTIZ_API_KEY",
  "POSTIZ_API_URL",

  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",

  "R2_ACCOUNT_ID",
  "SPOTIFY_CLIENT_ID",
  "SPOTIFY_CLIENT_SECRET",
  "SPOTIFY_REDIRECT_URI",
  "SPOTIFY_PLAYLIST_ID",

  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",

  "YOUTUBE_CLIENT_ID",
  "YOUTUBE_CLIENT_SECRET",
  "YOUTUBE_REDIRECT_URI",

  "YOUTUBE_API_KEY",

  "MIXCLOUD_CLIENT_ID",
  "MIXCLOUD_CLIENT_SECRET",

  "TWITCH_CLIENT_ID",
  "TWITCH_CLIENT_SECRET",

  "TIKTOK_CLIENT_KEY",
  "TIKTOK_CLIENT_SECRET",
  "TIKTOK_REDIRECT_URI",

  "GITHUB_TOKEN",
  "INSTAGRAM_CLIENT_ID",
  "INSTAGRAM_CLIENT_SECRET",

  "LASTFM_API_KEY",
  "LASTFM_SHARED_SECRET",
  "LASTFM_SESSION_KEY",

  "APPLE_MUSIC_TEAM_ID",
  "APPLE_MUSIC_KEY_ID",
  "APPLE_MUSIC_PRIVATE_KEY",

  "DISCOGS_USER_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHANNEL_ID",
  "DISCORD_WEBHOOK_URL",

  "DISCORD_ALERT_WEBHOOK",

  "BLUESKY_IDENTIFIER",
  "BLUESKY_APP_PASSWORD",
  "TURSO_DATABASE_URL",
  "TURSO_AUTH_TOKEN",

  "DEVICE_REPLICA_DB_URL",
  "DEVICE_REPLICA_DB_NAME",
  "TURSO_PLATFORM_ORG",
  "TURSO_PLATFORM_TOKEN",

  "TURSO_TELEMETRY_DATABASE_URL",
  "TURSO_TELEMETRY_AUTH_TOKEN",

  "CF_CACHE_PURGE_ZONE_ID",
  "CF_CACHE_PURGE_TOKEN",

  "EXPO_ACCESS_TOKEN",

  "OPENROUTER_API_KEY",
  "OPENROUTER_CONTEXT_MODEL",

  "OPENROUTER_CONTEXT_EFFORT",

  "OPENROUTER_SEARCH_MODEL",

  "OPENROUTER_REASONING_EFFORT",

  "SIMPLE_ANALYTICS_API_KEY",

  "OPENROUTER_CHAT_MODEL",
  "FLUNCLE_E2E",
  "SEARCH_ARCHIVE_RATE_LIMIT",
  "SONAR_BASE_URL",
  "SONAR_SECRET",
] as const;

export type EnvKey = (typeof envKeys)[number];

export async function loadLocalEnv(options: { force?: boolean } = {}): Promise<void> {
  if ((!import.meta.env.DEV && !options.force) || didLoadLocalEnv) {
    return;
  }

  if (process.env.VITEST) {
    didLoadLocalEnv = true;

    return;
  }

  const { config } = await import("dotenv");

  config({ path: ".dev.vars" });

  didLoadLocalEnv = true;
}

function disabledEnv(key: EnvKey, value: string | undefined): boolean {
  return (
    value?.trim() === "disabled-for-agents" ||
    ((key === "DISCORD_WEBHOOK_URL" || key === "DISCORD_ALERT_WEBHOOK") &&
      /^https?:\/\/discord\.invalid(?:[/:]|$)/i.test(value?.trim() ?? ""))
  );
}

export async function readEnv(key: EnvKey): Promise<string> {
  await loadLocalEnv();

  const value = process.env[key];

  if (disabledEnv(key, value)) {
    throw new Error(`Disabled ${key}: this integration is off in the current environment`);
  }

  if (!value?.trim()) {
    throw new Error(`Missing ${key}`);
  }

  return value;
}

export async function readOptionalEnv(key: EnvKey): Promise<string | undefined> {
  await loadLocalEnv();

  const value = process.env[key];

  return value?.trim() && !disabledEnv(key, value) ? value : undefined;
}

export async function readEnvs<const T extends readonly EnvKey[]>(
  keys: T,
): Promise<Record<T[number], string>> {
  return Object.fromEntries(
    await Promise.all(keys.map(async (key) => [key, await readEnv(key)])),
  ) as Record<T[number], string>;
}
