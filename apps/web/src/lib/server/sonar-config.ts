import { getSetting, setSetting } from "./settings";

export const SONAR_SONIC_ENABLED_KEY = "sonar_sonic_enabled";

export const SONAR_ARTISTS_ENABLED_KEY = "sonar_artists_enabled";

export const SONAR_LOG_ENABLED_KEY = "sonar_log_enabled";

export const SONAR_RECS_ENABLED_KEY = "sonar_recs_enabled";

export const SONAR_RECS_CATALOGUE_ENABLED_KEY = "sonar_recs_catalogue_enabled";

export const SONAR_MIX_ENABLED_KEY = "sonar_mix_enabled";

export const SONAR_TRACK_ENABLED_KEY = "sonar_track_enabled";

export async function isSonarTrackEnabled(): Promise<boolean> {
  return (await getSetting(SONAR_TRACK_ENABLED_KEY)) === "true";
}

export async function isSonarSonicEnabled(): Promise<boolean> {
  return (await getSetting(SONAR_SONIC_ENABLED_KEY)) === "true";
}

export async function isSonarArtistsEnabled(): Promise<boolean> {
  return (await getSetting(SONAR_ARTISTS_ENABLED_KEY)) === "true";
}

export async function isSonarLogEnabled(): Promise<boolean> {
  return (await getSetting(SONAR_LOG_ENABLED_KEY)) === "true";
}

export async function isSonarRecsEnabled(): Promise<boolean> {
  return (await getSetting(SONAR_RECS_ENABLED_KEY)) === "true";
}

export async function isSonarRecsCatalogueEnabled(): Promise<boolean> {
  return (await getSetting(SONAR_RECS_CATALOGUE_ENABLED_KEY)) === "true";
}

export async function isSonarMixEnabled(): Promise<boolean> {
  return (await getSetting(SONAR_MIX_ENABLED_KEY)) === "true";
}

export async function setSonarTrackEnabled(enabled: boolean): Promise<void> {
  await setSetting(SONAR_TRACK_ENABLED_KEY, enabled ? "true" : "false");
}

export const SONAR_TIMEOUT_MS = 800;
export const SONAR_DELTA_CADENCE_SECS = 30;
export const SONAR_RECONCILE_CADENCE_SECS = 21600;

export const SONAR_MAX_TOP_K = 1000;

export const SONAR_MAX_PROBES = 32;
