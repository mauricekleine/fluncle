import { BANNED_WORDS } from "./voice-words";

const BANNED_GEOGRAPHY = [
  "american",
  "americas",
  "america",
  "british",
  "britain",
  "england",
  "english",
  "london",
  "dutch",
  "holland",
  "netherlands",
  "european",
  "europe",
  "u.k.",
  "u.s.",
  "usa",
] as const;

const BANNED_WORD_MATCHERS: { regex: RegExp; word: string }[] = BANNED_WORDS.map((word) => ({
  regex: new RegExp(`\\b${word}\\b`, "i"),
  word,
}));

const BANNED_GEOGRAPHY_MATCHERS: { place: string; regex: RegExp }[] = BANNED_GEOGRAPHY.map(
  (place) => {
    const escaped = place.replace(/\./g, "\\.");
    const pattern = place.endsWith(".") ? `\\b${escaped}` : `\\b${escaped}\\b`;

    return { place, regex: new RegExp(pattern, "i") };
  },
);

export type VoiceGateViolation = { reason: string; word?: string };

export function maskEntityName(text: string, entityName: string): string {
  const name = entityName.trim();

  if (!name || !/\w/.test(name)) {
    return text;
  }

  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const lead = /^\w/.test(name) ? "(?<!\\w)" : "";
  const tail = /\w$/.test(name) ? "(?!\\w)" : "";

  return text.replace(new RegExp(`${lead}${escaped}${tail}`, "gi"), " ");
}

const UNSAYABLE_NAMES = new Set<string>([...BANNED_WORDS, ...BANNED_GEOGRAPHY]);

export function maskSubjectNames(text: string, names: readonly string[]): string {
  return [...names]
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && !UNSAYABLE_NAMES.has(name.toLowerCase()))
    .sort((a, b) => b.length - a.length)
    .reduce((masked, name) => maskEntityName(masked, name), text);
}

export function scanObservationScript(
  text: string,
  options?: { allowGeography?: boolean },
): VoiceGateViolation[] {
  const violations: VoiceGateViolation[] = [];
  const lower = text.toLowerCase();

  for (const { regex, word } of BANNED_WORD_MATCHERS) {
    if (regex.test(lower)) {
      violations.push({ reason: `banned identity word "${word}" (VOICE.md §3)`, word });
    }
  }

  if (!options?.allowGeography) {
    for (const { place, regex } of BANNED_GEOGRAPHY_MATCHERS) {
      if (regex.test(lower)) {
        violations.push({
          reason: `earthly geography "${place}" — the cosmos replaces the map; translate an origin into a far sector or drop it (recovered-audio-delivery.md)`,
          word: place,
        });
      }
    }
  }

  if (text.includes("!")) {
    violations.push({ reason: "exclamation mark (the Dry Rule bans them)" });
  }

  if (/\bwe\b/i.test(text)) {
    violations.push({
      reason: 'first-person plural "we" — Fluncle says "I", never "we" as a company',
    });
  }

  return violations;
}
