import { ApiError } from "./api-error";

export function echoWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function longestVerbatimTokenSpan(a: string, b: string): number {
  const left = echoWords(a);
  const right = echoWords(b);
  let best = 0;

  for (let i = 0; i < left.length; i += 1) {
    for (let j = 0; j < right.length; j += 1) {
      let run = 0;

      while (i + run < left.length && j + run < right.length && left[i + run] === right[j + run]) {
        run += 1;
      }

      if (run > best) {
        best = run;
      }
    }
  }

  return best;
}

export const NOTE_ECHO_DEFAULTS = {
  maxOverlap: 0.3,

  minPhraseWords: 4,
} as const;

export type EchoThresholds = {
  maxOverlap: number;
  minPhraseWords: number;
};

const MIN_OVERLAP_DIAL = 0.05;
const MAX_OVERLAP_DIAL = 1;
const MIN_PHRASE_DIAL = 2;
const MAX_PHRASE_DIAL = 20;

function parseDial(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);

  return raw !== undefined && Number.isFinite(parsed) && parsed >= min && parsed <= max
    ? parsed
    : fallback;
}

export function parseEchoThresholds(
  raw: { maxOverlap: string | undefined; minPhraseWords: string | undefined },
  defaults: EchoThresholds,
): EchoThresholds {
  return {
    maxOverlap: parseDial(raw.maxOverlap, defaults.maxOverlap, MIN_OVERLAP_DIAL, MAX_OVERLAP_DIAL),
    minPhraseWords: parseDial(
      raw.minPhraseWords,
      defaults.minPhraseWords,
      MIN_PHRASE_DIAL,
      MAX_PHRASE_DIAL,
    ),
  };
}

export function assertEchoThresholds(
  next: Partial<EchoThresholds>,
  gated: "note" | "script",
): void {
  const { maxOverlap, minPhraseWords } = next;

  if (
    minPhraseWords !== undefined &&
    (!Number.isInteger(minPhraseWords) ||
      minPhraseWords < MIN_PHRASE_DIAL ||
      minPhraseWords > MAX_PHRASE_DIAL)
  ) {
    throw new ApiError(
      "invalid_request",
      `minPhraseWords must be a whole number between ${MIN_PHRASE_DIAL} and ${MAX_PHRASE_DIAL} (a lift is a run of words; below ${MIN_PHRASE_DIAL} it would catch every sentence).`,
      400,
    );
  }

  if (
    maxOverlap !== undefined &&
    (!Number.isFinite(maxOverlap) || maxOverlap < MIN_OVERLAP_DIAL || maxOverlap > MAX_OVERLAP_DIAL)
  ) {
    throw new ApiError(
      "invalid_request",
      `maxOverlap must be between ${MIN_OVERLAP_DIAL} and ${MAX_OVERLAP_DIAL} (it is a Jaccard overlap; at 0 the gate would reject every ${gated}).`,
      400,
    );
  }
}

const ECHO_STOPWORDS = new Set(
  (
    "a an the and or but of to in on at it its is was be been this that these those " +
    "i my me you your he she they them we our us with without for from as into onto " +
    "over under before after then than so very just still yet even more most much " +
    "many had have has do does did doing done got get gets not no nor if when while " +
    "where how what who which one ones another other any every each both there here " +
    "now s t re ve ll d m"
  ).split(" "),
);

export function echoContentWords(text: string): string[] {
  return echoWords(text).filter((word) => !ECHO_STOPWORDS.has(word) && word.length > 2);
}

export function contentOverlap(a: string, b: string): number {
  const left = new Set(echoContentWords(a));
  const right = new Set(echoContentWords(b));

  if (left.size === 0 || right.size === 0) {
    return 0;
  }

  let shared = 0;

  for (const word of left) {
    if (right.has(word)) {
      shared += 1;
    }
  }

  return shared / new Set([...left, ...right]).size;
}

function liftedPhrase(a: string, b: string, minPhraseWords: number): string {
  const left = echoWords(a);
  const right = echoWords(b);
  let best: string[] = [];

  for (let i = 0; i < left.length; i += 1) {
    for (let j = 0; j < right.length; j += 1) {
      let run = 0;

      while (i + run < left.length && j + run < right.length && left[i + run] === right[j + run]) {
        run += 1;
      }

      if (run > best.length) {
        best = left.slice(i, i + run);
      }
    }
  }

  if (best.length < minPhraseWords) {
    return "";
  }

  const carriesContent = best.some((word) => !ECHO_STOPWORDS.has(word) && word.length > 2);

  return carriesContent ? best.join(" ") : "";
}

export type EchoNeighbor = { logId: string; text: string };

export type Echo = {
  echoes: boolean;

  logId: string | null;

  text: string;

  overlap: number;

  phrase: string;
};

export function scoreEcho(
  text: string,
  neighbors: readonly EchoNeighbor[],
  thresholds: EchoThresholds = NOTE_ECHO_DEFAULTS,
): Echo {
  let worst: Echo = { echoes: false, logId: null, overlap: 0, phrase: "", text: "" };
  const severity = (echo: Echo) => (echo.phrase ? 1 + echo.phrase.split(" ").length : echo.overlap);
  let worstSeverity = -1;

  for (const neighbor of neighbors) {
    if (!neighbor.text.trim()) {
      continue;
    }

    const phrase = liftedPhrase(text, neighbor.text, thresholds.minPhraseWords);
    const overlap = contentOverlap(text, neighbor.text);
    const candidate: Echo = {
      echoes: phrase.length > 0 || overlap >= thresholds.maxOverlap,
      logId: neighbor.logId,
      overlap,
      phrase,
      text: neighbor.text,
    };

    if (severity(candidate) > worstSeverity) {
      worstSeverity = severity(candidate);
      worst = candidate;
    }
  }

  return worst;
}
