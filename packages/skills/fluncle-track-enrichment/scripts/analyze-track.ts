#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);

  return index >= 0 ? process.argv[index + 1] : undefined;
}

const artist = arg("artist");
const title = arg("title");
const isrc = arg("isrc");
const archiveDir = arg("archive-dir");

const audioFile = arg("audio-file");

const log = (message: string) => console.error(`[analyze] ${message}`);

type Preview = { source: string; url: string };

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const VERSION_MARKER =
  /\b(mix|edit|version|remix|rmx|dub|vip|bootleg|rework|re-?edit|flip|refix|remaster(?:ed)?|instrumental)\b/i;
const REMIX_MARKER = /\b(remix|rmx|bootleg|vip|rework|re-?edit|flip|refix)\b/i;
const VERSION_STOPWORDS = new Set([
  "mix",
  "the",
  "and",
  "feat",
  "ft",
  "edit",
  "version",
  "remix",
  "rmx",
]);

function titleTokens(value: string): string[] {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

function stripVersionSuffix(value: string): string {
  const withoutBrackets = value.replace(/[([][^)\]]*[)\]]/g, " ");
  const parts = withoutBrackets.split(/\s+-\s+/);
  if (parts.length > 1 && VERSION_MARKER.test(parts[parts.length - 1] ?? "")) {
    return parts.slice(0, -1).join(" ");
  }
  return withoutBrackets;
}

export function titleMatches(findingTitle: string, candidateTitle: string): boolean {
  const a = new Set(titleTokens(stripVersionSuffix(findingTitle)));
  const b = new Set(titleTokens(stripVersionSuffix(candidateTitle)));
  if (a.size === 0 || b.size === 0) {
    return true;
  }
  let shared = 0;
  for (const tok of a) {
    if (b.has(tok)) {
      shared += 1;
    }
  }
  const union = a.size + b.size - shared;
  const jaccard = union > 0 ? shared / union : 0;
  const containment = shared / Math.min(a.size, b.size);
  return jaccard >= 0.6 || (containment >= 0.8 && shared >= 2);
}

const FEAT_MARKER = /^\s*(?:feat\.?|ft\.?)\b/i;

function remixTokenGroups(value: string): Set<string>[] {
  const groups: Set<string>[] = [];
  const parts = value.split(/\s+-\s+/);
  const tail = parts.length > 1 ? (parts[parts.length - 1] ?? "") : "";
  const bareTail = tail.replace(/[([][^)\]]*[)\]]/g, " ").trim();
  if (parts.length > 1 && REMIX_MARKER.test(bareTail)) {
    const bareTokens = titleTokens(bareTail);
    const group = new Set(bareTokens);
    const isBareMarker = bareTokens.every((t) => VERSION_STOPWORDS.has(t) || REMIX_MARKER.test(t));
    if (isBareMarker) {
      const credit = [...tail.matchAll(/[([]([^)\]]*?)[)\]]/g)]
        .map((match) => match[1] ?? "")
        .find((inner) => !FEAT_MARKER.test(inner));
      if (credit !== undefined && !VERSION_MARKER.test(credit)) {
        for (const token of titleTokens(credit)) {
          group.add(token);
        }
      }
    }
    groups.push(group);
  }
  for (const match of value.matchAll(/[([]([^)\]]*?)[)\]]/g)) {
    const inner = match[1] ?? "";
    if (REMIX_MARKER.test(inner)) {
      groups.push(new Set(titleTokens(inner)));
    }
  }
  return groups;
}

export function versionMatches(findingTitle: string, candidateTitle: string): boolean {
  const findingIsRemix = REMIX_MARKER.test(findingTitle);
  const candidateIsRemix = REMIX_MARKER.test(candidateTitle);

  if (findingIsRemix) {
    if (!candidateIsRemix) {
      return false;
    }
    const wantGroups = remixTokenGroups(findingTitle)
      .map((group) => [...group].filter((t) => !VERSION_STOPWORDS.has(t)))
      .filter((tokens) => tokens.length > 0);
    if (wantGroups.length === 0) {
      return true;
    }
    const candidateGroups = remixTokenGroups(candidateTitle);
    const haveGroups =
      candidateGroups.length > 0 ? candidateGroups : [new Set(titleTokens(candidateTitle))];
    return wantGroups.every((want) =>
      haveGroups.some((group) => want.every((token) => group.has(token))),
    );
  }

  return !candidateIsRemix;
}

export async function resolvePreviews(
  params: { artist?: string; isrc?: string; title?: string } = { artist, isrc, title },
): Promise<Preview[]> {
  const { artist: pArtist, isrc: pIsrc, title: pTitle } = params;
  const found: Preview[] = [];
  const push = (source: string, url: string | undefined | null) => {
    if (url && !found.some((p) => p.url === url)) {
      found.push({ source, url });
    }
  };

  const findingTitle = pTitle ?? "";

  if (pIsrc) {
    try {
      const response = await fetch(
        `https://api.deezer.com/track/isrc:${encodeURIComponent(pIsrc)}`,
      );
      const track = (await response.json()) as { error?: unknown; preview?: string };

      if (!track.error) {
        push("deezer:isrc", track.preview);
      }
    } catch {}
  }

  try {
    const query = `${pArtist ?? ""} ${pTitle ?? ""}`.trim();
    const response = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(query)}`);
    const body = (await response.json()) as {
      data?: Array<{ artist?: { name?: string }; preview?: string; title?: string }>;
    };
    const hit = (body.data ?? []).find(
      (item) =>
        item.preview &&
        normalize(item.artist?.name ?? "").includes(normalize(pArtist ?? "")) &&
        titleMatches(findingTitle, item.title ?? "") &&
        versionMatches(findingTitle, item.title ?? ""),
    );
    push("deezer:search", hit?.preview);
  } catch {}

  try {
    const term = encodeURIComponent(`${pArtist} ${pTitle}`);
    const response = await fetch(
      `https://itunes.apple.com/search?term=${term}&media=music&limit=8`,
    );
    const body = (await response.json()) as {
      results?: Array<{ artistName?: string; previewUrl?: string; trackName?: string }>;
    };
    const hit = (body.results ?? []).find(
      (item) =>
        item.previewUrl &&
        normalize(item.artistName ?? "").includes(normalize(pArtist ?? "")) &&
        titleMatches(findingTitle, item.trackName ?? "") &&
        versionMatches(findingTitle, item.trackName ?? ""),
    );
    push("itunes", hit?.previewUrl);
  } catch {}

  return found;
}

const SAMPLE_RATE = 22050;

export function decodeWav(buf: Buffer): Float32Array {
  if (
    buf.length < 44 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("invalid wav header");
  }

  let offset = 12;
  let dataOffset = -1;
  let dataLength = 0;
  let bitsPerSample = 16;

  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);

    if (id === "fmt " && offset + 24 <= buf.length && size >= 16) {
      bitsPerSample = buf.readUInt16LE(offset + 22);
    }

    if (id === "data") {
      dataOffset = offset + 8;
      dataLength = Math.min(size, Math.max(0, buf.length - dataOffset));
      break;
    }

    const next = offset + 8 + size + (size % 2);
    if (next <= offset) {
      break;
    }
    offset = next;
  }

  if (dataOffset < 0) {
    throw new Error("no data chunk in wav");
  }
  if (bitsPerSample !== 16) {
    throw new Error(`unsupported wav bit depth: ${bitsPerSample}`);
  }

  const count = Math.floor(dataLength / 2);
  const samples = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768;
  }

  return samples;
}

type LoadedPreview = {
  bytes: Buffer;
  mime: string;
  samples: Float32Array;
};

export function decodeToSamples(inputPath: string): Float32Array {
  const dir = mkdtempSync(join(tmpdir(), "fluncle-decode-"));

  try {
    const wavPath = join(dir, "decoded.wav");
    const result = spawnSync(
      "ffmpeg",
      ["-y", "-i", inputPath, "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "wav", wavPath],
      { stdio: ["ignore", "ignore", "ignore"] },
    );

    if (result.status !== 0) {
      throw new Error("ffmpeg decode failed (is ffmpeg installed and on PATH?)");
    }

    return decodeWav(readFileSync(wavPath));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

async function loadPreview(previewUrl: string): Promise<LoadedPreview> {
  const dir = mkdtempSync(join(tmpdir(), "fluncle-analyze-"));

  try {
    const srcPath = join(dir, "preview");
    const response = await fetch(previewUrl);
    const bytes = Buffer.from(await response.arrayBuffer());
    writeFileSync(srcPath, bytes);

    return {
      bytes,
      mime:
        normalizePreviewMime(response.headers.get("content-type") ?? "") ??
        inferPreviewMime(previewUrl) ??
        "audio/mpeg",
      samples: decodeToSamples(srcPath),
    };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

export function loadLocalFile(filePath: string): LoadedPreview {
  return {
    bytes: readFileSync(filePath),
    mime: inferFileMime(filePath),
    samples: decodeToSamples(filePath),
  };
}

function normalizePreviewMime(value: string): string | undefined {
  const mime = value.split(";")[0]?.trim().toLowerCase();

  if (mime === "audio/mpeg" || mime === "audio/mp3") {
    return "audio/mpeg";
  }

  if (mime === "audio/mp4" || mime === "audio/x-m4a" || mime === "audio/m4a") {
    return "audio/mp4";
  }

  if (mime === "audio/aac") {
    return "audio/aac";
  }

  return undefined;
}

function inferPreviewMime(url: string): string | undefined {
  const pathname = new URL(url).pathname.toLowerCase();

  if (pathname.endsWith(".mp3")) {
    return "audio/mpeg";
  }

  if (pathname.endsWith(".m4a")) {
    return "audio/mp4";
  }

  if (pathname.endsWith(".aac")) {
    return "audio/aac";
  }

  return undefined;
}

function inferFileMime(filePath: string): string {
  const lower = filePath.toLowerCase();

  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) {
    return "audio/mp4";
  }

  if (lower.endsWith(".aac")) {
    return "audio/aac";
  }

  if (lower.endsWith(".opus")) {
    return "audio/opus";
  }

  if (lower.endsWith(".webm")) {
    return "audio/webm";
  }

  if (lower.endsWith(".flac")) {
    return "audio/flac";
  }

  if (lower.endsWith(".wav")) {
    return "audio/wav";
  }

  if (lower.endsWith(".ogg") || lower.endsWith(".oga")) {
    return "audio/ogg";
  }

  return "audio/mpeg";
}

function previewExtension(mime: string): string {
  if (mime === "audio/mp4") {
    return "m4a";
  }

  if (mime === "audio/aac") {
    return "aac";
  }

  return "mp3";
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;

  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;

    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }

    j ^= bit;

    if (i < j) {
      [re[i], re[j]] = [re[j] ?? 0, re[i] ?? 0];
      [im[i], im[j]] = [im[j] ?? 0, im[i] ?? 0];
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);

    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;

      for (let k = 0; k < len >> 1; k++) {
        const ar = re[i + k] ?? 0;
        const ai = im[i + k] ?? 0;
        const br = (re[i + k + (len >> 1)] ?? 0) * cr - (im[i + k + (len >> 1)] ?? 0) * ci;
        const bi = (re[i + k + (len >> 1)] ?? 0) * ci + (im[i + k + (len >> 1)] ?? 0) * cr;
        re[i + k] = ar + br;
        im[i + k] = ai + bi;
        re[i + k + (len >> 1)] = ar - br;
        im[i + k + (len >> 1)] = ai - bi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

type KeyProfiles = { major: number[]; minor: number[] };

const KEY_PROFILE_EDMA: KeyProfiles = {
  major: [1.0, 0.29, 0.5, 0.4, 0.6, 0.56, 0.32, 0.8, 0.31, 0.45, 0.42, 0.39],
  minor: [1.0, 0.31, 0.44, 0.58, 0.33, 0.49, 0.29, 0.78, 0.43, 0.29, 0.53, 0.32],
};

const KEY_PROFILE_KRUMHANSL: KeyProfiles = {
  major: [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
  minor: [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
};

const KEY_PROFILE_TEMPERLEY: KeyProfiles = {
  major: [5.0, 2.0, 3.5, 2.0, 4.5, 4.0, 2.0, 4.5, 2.0, 3.5, 1.5, 4.0],
  minor: [5.0, 2.0, 3.5, 4.5, 2.0, 4.0, 2.0, 4.5, 3.5, 2.0, 1.5, 4.0],
};

const KEY_PROFILE_EDMM: KeyProfiles = {
  major: [0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083, 0.083],
  minor: [
    0.17235348, 0.04, 0.0761009, 0.12, 0.05621498, 0.08527853, 0.0497915, 0.13451001, 0.07458916,
    0.05003023, 0.09187879, 0.05545106,
  ],
};

const KEY_PROFILE_DEFAULT: KeyProfiles = {
  major: KEY_PROFILE_EDMA.major,
  minor: KEY_PROFILE_EDMM.minor,
};

export const KEY_PROFILES = {
  default: KEY_PROFILE_DEFAULT,
  edma: KEY_PROFILE_EDMA,
  edmm: KEY_PROFILE_EDMM,
  krumhansl: KEY_PROFILE_KRUMHANSL,
  temperley: KEY_PROFILE_TEMPERLEY,
};

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;

  for (let i = 0; i < n; i++) {
    num += ((a[i] ?? 0) - ma) * ((b[i] ?? 0) - mb);
    da += ((a[i] ?? 0) - ma) ** 2;
    db += ((b[i] ?? 0) - mb) ** 2;
  }

  return num / (Math.sqrt(da * db) || 1);
}

type Spectral = {
  centroidHz: number;
  highRatio: number;
  midFlatness: number;
  subBassRatio: number;
};

export function spectral(samples: Float32Array): Spectral {
  const N = 4096;
  const hop = 2048;
  if (samples.length < N) {
    return { centroidHz: 0, highRatio: 0, midFlatness: 0, subBassRatio: 0 };
  }
  const hann = new Float64Array(N);

  for (let i = 0; i < N; i++) {
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  }

  const windowSamples = Math.min(samples.length, SAMPLE_RATE * BPM_WINDOW_S);
  let sliceStart = 0;
  if (samples.length > windowSamples + N) {
    const { bass, env, hopSamples, hops } = onsetEnvelope(samples, BPM_HOP_MS);
    const winHops = Math.min(hops, Math.round((BPM_WINDOW_S * 1000) / BPM_HOP_MS));
    const winStartHop = strongestOnsetWindowStart(env, bass, winHops);
    sliceStart = Math.min(samples.length - windowSamples, winStartHop * hopSamples);
  }
  const sliceEnd = Math.min(samples.length, sliceStart + windowSamples);

  const avgPow = new Float64Array(N / 2);
  let frames = 0;
  let flatnessSum = 0;
  let flatnessFrames = 0;

  for (let start = sliceStart; start + N <= sliceEnd; start += hop) {
    const re = new Float64Array(N);
    const im = new Float64Array(N);

    for (let i = 0; i < N; i++) {
      re[i] = (samples[start + i] ?? 0) * (hann[i] ?? 0);
    }

    fft(re, im);

    let midLogSum = 0;
    let midPowSum = 0;
    let midBins = 0;

    for (let b = 1; b < N / 2; b++) {
      const r = re[b] ?? 0;
      const j = im[b] ?? 0;
      const pow = r * r + j * j;
      avgPow[b] = (avgPow[b] ?? 0) + pow;
      const freq = (b * SAMPLE_RATE) / N;
      if (freq >= 300 && freq <= 3000) {
        midLogSum += Math.log(pow + 1e-12);
        midPowSum += pow;
        midBins++;
      }
    }

    if (midBins > 0 && midPowSum > 1e-9) {
      const geo = Math.exp(midLogSum / midBins);
      const arith = midPowSum / midBins;
      flatnessSum += Math.min(1, geo / arith);
      flatnessFrames++;
    }

    frames++;
  }

  for (let b = 0; b < avgPow.length; b++) {
    avgPow[b] = (avgPow[b] ?? 0) / (frames || 1);
  }

  let total = 0;
  let centroidNum = 0;
  let subBass = 0;
  let high = 0;

  for (let b = 1; b < avgPow.length; b++) {
    const freq = (b * SAMPLE_RATE) / N;
    const p = avgPow[b] ?? 0;
    total += p;
    centroidNum += freq * p;

    if (freq < 120) {
      subBass += p;
    }

    if (freq > 5000) {
      high += p;
    }
  }

  return {
    centroidHz: Math.round(centroidNum / (total || 1)),
    highRatio: Number((high / (total || 1)).toFixed(3)),
    midFlatness: Number((flatnessFrames > 0 ? flatnessSum / flatnessFrames : 0).toFixed(3)),
    subBassRatio: Number((subBass / (total || 1)).toFixed(3)),
  };
}

type KeyOptions = {
  compression: "log" | "none" | "sqrt";
  edgeSkipS: number;
  harmonicDecay: number;
  harmonics: number;
  hopS: number;
  majorBias: number;
  maxHz: number;
  minHz: number;
  peakThreshold: number;
  profiles: KeyProfiles;
  segmentS: number;
  tuning: boolean;
};

const KEY_DEFAULTS: KeyOptions = {
  compression: "sqrt",
  edgeSkipS: 3,
  harmonicDecay: 0.6,
  harmonics: 4,
  hopS: 6,

  majorBias: 0.15,
  maxHz: 3520,
  minHz: 110,
  peakThreshold: 0.1,
  profiles: KEY_PROFILE_DEFAULT,
  segmentS: 12,
  tuning: true,
};

const KEY_FFT = 8192;
const KEY_HOP = 4096;
const KEY_HANN = (() => {
  const w = new Float64Array(KEY_FFT);

  for (let i = 0; i < KEY_FFT; i++) {
    w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (KEY_FFT - 1));
  }

  return w;
})();

function compressMag(m: number, mode: KeyOptions["compression"]): number {
  if (mode === "log") {
    return Math.log1p(m);
  }

  if (mode === "sqrt") {
    return Math.sqrt(m);
  }

  return m;
}

function framePeaks(
  samples: Float32Array,
  start: number,
  opts: KeyOptions,
): Array<{ freq: number; mag: number }> {
  const N = KEY_FFT;
  const re = new Float64Array(N);
  const im = new Float64Array(N);

  for (let i = 0; i < N; i++) {
    re[i] = (samples[start + i] ?? 0) * (KEY_HANN[i] ?? 0);
  }

  fft(re, im);

  const half = N / 2;
  const mag = new Float64Array(half);
  const binHz = SAMPLE_RATE / N;
  const loBin = Math.max(2, Math.floor(opts.minHz / binHz));
  const hiBin = Math.min(half - 2, Math.ceil(opts.maxHz / binHz));
  let maxMag = 0;

  for (let b = Math.max(1, loBin - 1); b <= Math.min(half - 1, hiBin + 1); b++) {
    const m = Math.hypot(re[b] ?? 0, im[b] ?? 0);
    mag[b] = m;

    if (b >= loBin && b <= hiBin && m > maxMag) {
      maxMag = m;
    }
  }

  const peaks: Array<{ freq: number; mag: number }> = [];

  if (maxMag <= 0) {
    return peaks;
  }

  const threshold = opts.peakThreshold * maxMag;

  for (let b = loBin; b <= hiBin; b++) {
    const m = mag[b] ?? 0;

    if (m < threshold || m < (mag[b - 1] ?? 0) || m < (mag[b + 1] ?? 0)) {
      continue;
    }

    const a = mag[b - 1] ?? 0;
    const c = mag[b + 1] ?? 0;
    const denom = a - 2 * m + c;
    const delta = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
    peaks.push({ freq: (b + delta) * binHz, mag: m });
  }

  return peaks;
}

function estimateTuning(samples: Float32Array, lo: number, hi: number, opts: KeyOptions): number {
  let sx = 0;
  let sy = 0;

  for (let start = lo; start + KEY_FFT <= hi; start += KEY_HOP) {
    for (const p of framePeaks(samples, start, opts)) {
      const midi = 69 + 12 * Math.log2(p.freq / 440);
      const angle = 2 * Math.PI * (midi - Math.round(midi));
      const w = Math.sqrt(p.mag);
      sx += w * Math.cos(angle);
      sy += w * Math.sin(angle);
    }
  }

  return sx === 0 && sy === 0 ? 0 : Math.atan2(sy, sx) / (2 * Math.PI);
}

function segmentChroma(
  samples: Float32Array,
  from: number,
  to: number,
  opts: KeyOptions,
  tuning: number,
): number[] {
  const chroma = Array.from({ length: 12 }, () => 0);

  for (let start = from; start + KEY_FFT <= to; start += KEY_HOP) {
    const peaks = framePeaks(samples, start, opts);

    if (peaks.length === 0) {
      continue;
    }

    const frame = Array.from({ length: 12 }, () => 0);

    for (const p of peaks) {
      const amp = compressMag(p.mag, opts.compression);

      for (let h = 1; h <= opts.harmonics; h++) {
        const f0 = p.freq / h;

        if (f0 < opts.minHz || f0 > opts.maxHz) {
          continue;
        }

        const midi = 69 + 12 * Math.log2(f0 / 440) - tuning;
        const pc = ((Math.round(midi) % 12) + 12) % 12;
        frame[pc] = (frame[pc] ?? 0) + amp * opts.harmonicDecay ** (h - 1);
      }
    }

    let sum = 0;

    for (const v of frame) {
      sum += v;
    }

    if (sum > 0) {
      for (let i = 0; i < 12; i++) {
        chroma[i] = (chroma[i] ?? 0) + (frame[i] ?? 0) / sum;
      }
    }
  }

  return chroma;
}

function rotateProfile(profile: number[], root: number): number[] {
  return profile.map((_, i) => profile[(i - root + 12) % 12] ?? 0);
}

function scoreChroma(
  chroma: number[],
  profiles: KeyProfiles,
  majorBias: number,
): { corr: number; mode: "major" | "minor"; root: number } {
  let bestCorr = -2;
  let bestMode: "major" | "minor" = "major";
  let bestRoot = 0;

  for (let r = 0; r < 12; r++) {
    const candidates = [
      {
        corr: pearson(chroma, rotateProfile(profiles.major, r)) - majorBias,
        mode: "major" as const,
      },
      { corr: pearson(chroma, rotateProfile(profiles.minor, r)), mode: "minor" as const },
    ];

    for (const candidate of candidates) {
      if (candidate.corr > bestCorr) {
        bestCorr = candidate.corr;
        bestMode = candidate.mode;
        bestRoot = r;
      }
    }
  }

  return { corr: bestCorr, mode: bestMode, root: bestRoot };
}

export function estimateKey(
  samples: Float32Array,
  opts?: Partial<KeyOptions>,
): { confidence: number; key: string } {
  const o: KeyOptions = { ...KEY_DEFAULTS, ...opts };
  const edge = Math.round(o.edgeSkipS * SAMPLE_RATE);
  const segLen = Math.round(o.segmentS * SAMPLE_RATE);
  const hop = Math.max(1, Math.round(o.hopS * SAMPLE_RATE));

  let lo = edge;
  let hi = samples.length - edge;

  if (hi - lo < KEY_FFT) {
    lo = 0;
    hi = samples.length;
  }

  if (hi - lo < KEY_FFT) {
    return { confidence: 0, key: "unknown" };
  }

  const tuning = o.tuning ? estimateTuning(samples, lo, hi, o) : 0;

  const segments: number[][] = [];
  const span = hi - lo;
  const window = Math.min(segLen, span);

  for (let from = lo; from + window <= hi; from += hop) {
    const to = Math.min(from + window, hi);
    const chroma = segmentChroma(samples, from, to, o, tuning);
    let sum = 0;

    for (const v of chroma) {
      sum += v;
    }

    if (sum > 0) {
      segments.push(chroma);
    }

    if (to >= hi) {
      break;
    }
  }

  if (segments.length === 0) {
    return { confidence: 0, key: "unknown" };
  }

  const global = Array.from({ length: 12 }, () => 0);
  const segScores = segments.map((chroma) => scoreChroma(chroma, o.profiles, o.majorBias));

  for (let s = 0; s < segments.length; s++) {
    const chroma = segments[s];
    const weight = Math.max(0.05, segScores[s]?.corr ?? 0);
    for (let i = 0; i < 12; i++) {
      global[i] = (global[i] ?? 0) + (chroma?.[i] ?? 0) * weight;
    }
  }

  const winner = scoreChroma(global, o.profiles, o.majorBias);
  const label = `${NOTES[winner.root]} ${winner.mode}`;

  if (segments.length < 2) {
    return { confidence: 0, key: label };
  }

  let agreeWeight = 0;
  let totalWeight = 0;

  for (let s = 0; s < segments.length; s++) {
    const sc = segScores[s];
    if (!sc) {
      continue;
    }
    const w = Math.max(0.05, sc.corr);
    totalWeight += w;
    if (sc.root === winner.root && sc.mode === winner.mode) {
      agreeWeight += w;
    }
  }

  return {
    confidence: Number((totalWeight > 0 ? agreeWeight / totalWeight : 0).toFixed(2)),
    key: label,
  };
}

const BPM_HOP_MS = 10;

const ONSET_REFRACTORY_MS = 60;
const BPM_WINDOW_S = 20;
const BPM_CONFIDENCE_FLOOR = 0.15;
const BPM_BAND_MIN = 150;
const BPM_BAND_MAX = 190;
const BPM_GLOBAL_MIN = 60;
const BPM_GLOBAL_MAX = 200;
const BASS_CUTOFF_HZ = 150;
const MID_CUTOFF_HZ = 2000;

function lowpassAlpha(cutoffHz: number, sampleRate: number): number {
  const dt = 1 / sampleRate;
  const rc = 1 / (2 * Math.PI * cutoffHz);

  return dt / (rc + dt);
}

function foldToBand(bpm: number): number | null {
  for (const m of [1, 2, 0.5, 4, 0.25]) {
    const c = bpm * m;

    if (c >= BPM_BAND_MIN && c <= BPM_BAND_MAX) {
      return c;
    }
  }

  return null;
}

export async function acousticBrainzBpmByIsrc(
  isrc: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  if (!isrc) {
    return null;
  }

  const userAgent = "fluncle-track-enrichment/1.0 ( hey@mauricekleine.com )";
  const headers = { "User-Agent": userAgent };

  try {
    const mbResponse = await fetchImpl(
      `https://musicbrainz.org/ws/2/recording?query=isrc:${encodeURIComponent(isrc)}&fmt=json`,
      { headers },
    );

    if (!mbResponse.ok) {
      return null;
    }

    const mbBody = (await mbResponse.json()) as { recordings?: Array<{ id?: string }> };
    const mbid = mbBody.recordings?.[0]?.id;

    if (!mbid) {
      return null;
    }

    const abResponse = await fetchImpl(
      `https://acousticbrainz.org/api/v1/${encodeURIComponent(mbid)}/low-level`,
      { headers },
    );

    if (!abResponse.ok) {
      return null;
    }

    const abBody = (await abResponse.json()) as { rhythm?: { bpm?: unknown } };
    const bpm = abBody.rhythm?.bpm;

    if (typeof bpm !== "number" || !Number.isFinite(bpm) || bpm <= 0) {
      return null;
    }

    const folded = foldToBand(bpm);

    return folded === null ? null : Number(folded.toFixed(2));
  } catch {
    return null;
  }
}

function onsetEnvelope(
  samples: Float32Array,
  hopMs: number,
): { bass: Float32Array; env: Float32Array; hopSamples: number; hops: number } {
  const hopSamples = Math.max(1, Math.round((hopMs / 1000) * SAMPLE_RATE));
  const hops = Math.floor(samples.length / hopSamples);
  const aBass = lowpassAlpha(BASS_CUTOFF_HZ, SAMPLE_RATE);
  const aMid = lowpassAlpha(MID_CUTOFF_HZ, SAMPLE_RATE);
  let lpBass = 0;
  let lpMid = 0;

  const bass = new Float32Array(hops);
  const mid = new Float32Array(hops);
  const high = new Float32Array(hops);

  for (let h = 0; h < hops; h++) {
    let sBass = 0;
    let sMid = 0;
    let sHigh = 0;
    const start = h * hopSamples;

    for (let i = 0; i < hopSamples; i++) {
      const x = samples[start + i] ?? 0;
      lpBass += aBass * (x - lpBass);
      lpMid += aMid * (x - lpMid);
      const bassV = lpBass;
      const midV = lpMid - lpBass;
      const highV = x - lpMid;
      sBass += bassV * bassV;
      sMid += midV * midV;
      sHigh += highV * highV;
    }

    bass[h] = Math.sqrt(sBass / hopSamples);
    mid[h] = Math.sqrt(sMid / hopSamples);
    high[h] = Math.sqrt(sHigh / hopSamples);
  }

  const env = new Float32Array(hops);

  for (let h = 1; h < hops; h++) {
    env[h] =
      Math.max(0, (bass[h] ?? 0) - (bass[h - 1] ?? 0)) +
      Math.max(0, (mid[h] ?? 0) - (mid[h - 1] ?? 0)) +
      Math.max(0, (high[h] ?? 0) - (high[h - 1] ?? 0));
  }

  return { bass, env, hopSamples, hops };
}

function onsetRateOf(samples: Float32Array): number {
  const { env, hops } = onsetEnvelope(samples, BPM_HOP_MS);
  if (hops < 3) {
    return 0;
  }
  let envMean = 0;

  for (let h = 0; h < hops; h++) {
    envMean += env[h] ?? 0;
  }

  envMean /= Math.max(1, hops);
  const envStd = Math.sqrt(env.reduce((s, v) => s + (v - envMean) ** 2, 0) / Math.max(1, hops));
  const onsetThreshold = envMean + 0.6 * envStd;
  const refractoryHops = Math.max(1, Math.round(ONSET_REFRACTORY_MS / BPM_HOP_MS));
  let onsets = 0;
  let lastOnsetHop = -refractoryHops;

  for (let h = 1; h < env.length - 1; h++) {
    if (
      h - lastOnsetHop >= refractoryHops &&
      (env[h] ?? 0) > onsetThreshold &&
      (env[h] ?? 0) >= (env[h - 1] ?? 0) &&
      (env[h] ?? 0) >= (env[h + 1] ?? 0)
    ) {
      onsets++;
      lastOnsetHop = h;
    }
  }

  return Number((onsets / Math.max(1e-6, (hops * BPM_HOP_MS) / 1000)).toFixed(2));
}

function strongestOnsetWindowStart(env: Float32Array, bass: Float32Array, winHops: number): number {
  const hops = env.length;
  if (hops <= winHops) {
    return 0;
  }
  let winStart = 0;

  let envMax = 1e-9;
  let bassMax = 1e-9;

  for (let h = 0; h < hops; h++) {
    if ((env[h] ?? 0) > envMax) {
      envMax = env[h] ?? 0;
    }

    if ((bass[h] ?? 0) > bassMax) {
      bassMax = bass[h] ?? 0;
    }
  }

  let onsetRun = 0;
  let bassRun = 0;

  for (let h = 0; h < winHops; h++) {
    onsetRun += (env[h] ?? 0) / envMax;
    bassRun += (bass[h] ?? 0) / bassMax;
  }

  let bestWindowScore = onsetRun + 2 * bassRun;

  for (let h = winHops; h < hops; h++) {
    onsetRun += ((env[h] ?? 0) - (env[h - winHops] ?? 0)) / envMax;
    bassRun += ((bass[h] ?? 0) - (bass[h - winHops] ?? 0)) / bassMax;
    const score = onsetRun + 2 * bassRun;

    if (score > bestWindowScore) {
      bestWindowScore = score;
      winStart = h - winHops + 1;
    }
  }

  return winStart;
}

export function estimateBpm(samples: Float32Array): {
  bpm: number | null;
  bpmConfidence: number;
  onsetRate: number;
} {
  const onsetRate = onsetRateOf(samples);

  const { bass, env, hopSamples, hops } = onsetEnvelope(samples, BPM_HOP_MS);

  const winHops = Math.min(hops, Math.round((BPM_WINDOW_S * 1000) / BPM_HOP_MS));
  const winStart = strongestOnsetWindowStart(env, bass, winHops);

  const smoothed = new Float32Array(hops);

  for (let h = 0; h < hops; h++) {
    smoothed[h] = ((env[h - 1] ?? 0) + 2 * (env[h] ?? 0) + (env[h + 1] ?? 0)) / 4;
  }

  const win = smoothed.subarray(winStart, winStart + winHops);
  let winMean = 0;

  for (const v of win) {
    winMean += v;
  }

  winMean /= Math.max(1, win.length);
  const centered = Float64Array.from(win, (v) => v - winMean);

  const envRate = SAMPLE_RATE / hopSamples;

  const maxLag = Math.min(centered.length - 1, Math.ceil((60 / BPM_GLOBAL_MIN) * envRate * 4) + 2);
  const ac = new Float64Array(maxLag + 1);

  for (let lag = 0; lag <= maxLag; lag++) {
    let acc = 0;

    for (let i = lag; i < centered.length; i++) {
      acc += (centered[i] ?? 0) * (centered[i - lag] ?? 0);
    }

    ac[lag] = acc / Math.max(1, centered.length - lag);
  }

  const energy0 = ac[0] ?? 0;

  if (energy0 <= 0) {
    return { bpm: null, bpmConfidence: 0, onsetRate };
  }

  const interp = (x: number): number => {
    const i = Math.round(x);

    if (i < 1 || i + 1 > maxLag) {
      return 0;
    }

    const a = ac[i - 1] ?? 0;
    const b = ac[i] ?? 0;
    const c = ac[i + 1] ?? 0;
    const f = x - i;

    return b + 0.5 * f * (c - a) + 0.5 * f * f * (a - 2 * b + c);
  };

  const combScore = (bpm: number): number => {
    const period = (60 / bpm) * envRate;
    let score = 0;
    let weights = 0;

    for (let k = 1; k <= 8; k++) {
      const lag = k * period;

      if (lag > maxLag) {
        break;
      }

      score += interp(lag);
      weights += 1;
    }

    return weights > 0 ? score / weights : -Infinity;
  };

  let bestGlobalBpm = 0;
  let bestGlobalScore = -Infinity;
  for (let bpm = BPM_GLOBAL_MIN; bpm <= BPM_GLOBAL_MAX; bpm += 0.25) {
    const score = combScore(bpm);
    if (score > bestGlobalScore) {
      bestGlobalScore = score;
      bestGlobalBpm = bpm;
    }
  }

  let bestBpm = 0;
  let bestScore = -Infinity;
  const fineStepsPerBpm = 50;
  const minFineStep = (BPM_BAND_MIN - 2) * fineStepsPerBpm;
  const maxFineStep = (BPM_BAND_MAX + 2) * fineStepsPerBpm;

  for (let step = minFineStep; step <= maxFineStep; step++) {
    const bpm = step / fineStepsPerBpm;
    const score = combScore(bpm);

    if (score > bestScore) {
      bestScore = score;
      bestBpm = bpm;
    }
  }

  const isOctaveRelated = (a: number, b: number): boolean => {
    if (a <= 0 || b <= 0) {
      return false;
    }
    const r = a / b;
    return (
      Math.abs(r - 1) < 0.03 ||
      Math.abs(r - 2) < 0.06 ||
      Math.abs(r - 0.5) < 0.015 ||
      Math.abs(r - 4) < 0.12
    );
  };

  const sub34 = combScore(bestBpm * 0.75);
  const sub23 = combScore(bestBpm * (2 / 3));
  const aliasedBySubMultiple = sub34 > bestScore * 1.05 || sub23 > bestScore * 1.05;
  const beatenByOutOfBand =
    bestGlobalScore > bestScore * 1.15 && !isOctaveRelated(bestBpm, bestGlobalBpm);

  const rawConfidence = Math.max(0, bestScore / energy0);
  const endpointTolerance = 0.05;
  const inBand =
    bestBpm >= BPM_BAND_MIN - endpointTolerance && bestBpm <= BPM_BAND_MAX + endpointTolerance;
  const rejectedAlias = aliasedBySubMultiple || beatenByOutOfBand;
  const confidence = rejectedAlias
    ? Math.min(rawConfidence, BPM_CONFIDENCE_FLOOR * 0.5)
    : rawConfidence;
  const reliable = inBand && !rejectedAlias && confidence >= BPM_CONFIDENCE_FLOOR;
  const clampedBpm = Math.min(BPM_BAND_MAX, Math.max(BPM_BAND_MIN, bestBpm));

  return {
    bpm: reliable ? Number(clampedBpm.toFixed(2)) : null,
    bpmConfidence: Number(confidence.toFixed(3)),
    onsetRate,
  };
}

const KEY_CONFIDENCE_FLOOR = 0.6;

type PreviewAnalysis = {
  bytes: Buffer;
  key: { confidence: number; key: string };
  mime: string;
  source: string;
  spec: Spectral;
  tempo: { bpm: number | null; bpmConfidence: number; onsetRate: number };
};

if (import.meta.main) {
  if (!artist || !title) {
    console.error(
      'usage: bun analyze-track.ts --artist "<artist>" --title "<title>" [--isrc <isrc>] [--audio-file <path>]',
    );
    process.exit(1);
  }

  const analyses: PreviewAnalysis[] = [];

  if (audioFile) {
    log(`analyzing captured full song ${audioFile}`);

    try {
      const loaded = loadLocalFile(audioFile);
      const spec = spectral(loaded.samples);
      const key = estimateKey(loaded.samples);
      const tempo = estimateBpm(loaded.samples);
      log(
        `audio-file (${(loaded.samples.length / SAMPLE_RATE).toFixed(1)}s): bpm ${tempo.bpm ?? "null"} (conf ${tempo.bpmConfidence}), key ${key.key} (conf ${key.confidence})`,
      );
      analyses.push({
        bytes: loaded.bytes,
        key,
        mime: loaded.mime,
        source: "audio-file",
        spec,
        tempo,
      });
    } catch (error) {
      console.error(
        `[analyze] audio-file decode failed — ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(2);
    }
  } else {
    log(`resolving previews for ${artist} — ${title}`);
    const previews = await resolvePreviews();

    if (previews.length === 0) {
      console.error("[analyze] no preview found — cannot analyze");
      process.exit(2);
    }

    log(`found ${previews.length} preview(s): ${previews.map((p) => p.source).join(", ")}`);

    for (const preview of previews) {
      try {
        const loaded = await loadPreview(preview.url);
        const spec = spectral(loaded.samples);
        const key = estimateKey(loaded.samples);
        const tempo = estimateBpm(loaded.samples);
        log(
          `${preview.source} (${(loaded.samples.length / SAMPLE_RATE).toFixed(1)}s): bpm ${tempo.bpm ?? "null"} (conf ${tempo.bpmConfidence}), key ${key.key} (conf ${key.confidence})`,
        );
        analyses.push({
          bytes: loaded.bytes,
          key,
          mime: loaded.mime,
          source: preview.source,
          spec,
          tempo,
        });
      } catch (error) {
        log(
          `${preview.source}: skipped — ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (analyses.length === 0) {
    console.error("[analyze] nothing decoded — cannot analyze");
    process.exit(2);
  }

  const primary = [...analyses].sort((a, b) => b.tempo.bpmConfidence - a.tempo.bpmConfidence)[0];
  const bestBpm = [...analyses]
    .sort((a, b) => b.tempo.bpmConfidence - a.tempo.bpmConfidence)
    .find((a) => a.tempo.bpm !== null);
  const bestKey = [...analyses].sort((a, b) => b.key.confidence - a.key.confidence)[0];

  if (!primary || !bestKey) {
    throw new Error("No decoded analysis is available");
  }

  let outputBpm = bestBpm?.tempo.bpm ?? null;
  let bpmSource = bestBpm?.source ?? null;

  if (outputBpm === null && isrc) {
    const fallbackBpm = await acousticBrainzBpmByIsrc(isrc);

    if (fallbackBpm !== null) {
      outputBpm = fallbackBpm;
      bpmSource = "acousticbrainz";
      log(`bpm fallback: acousticbrainz by isrc ${isrc} -> ${fallbackBpm}`);
    } else {
      log(`bpm fallback: acousticbrainz by isrc ${isrc} -> miss (staying null)`);
    }
  }

  const reliableKey = bestKey.key.confidence >= KEY_CONFIDENCE_FLOOR ? bestKey.key.key : null;
  let archivePreview:
    | {
        mime: string;
        path: string;
        source: string;
      }
    | undefined;

  if (archiveDir && audioFile) {
    log("archive-dir ignored: analyzing the captured full song (--audio-file) — the preview");
    log("archive takes 30s previews only, and the full song is already stored in private R2");
  } else if (archiveDir) {
    mkdirSync(archiveDir, { recursive: true });
    const path = join(archiveDir, `preview.${previewExtension(primary.mime)}`);
    writeFileSync(path, primary.bytes);
    archivePreview = { mime: primary.mime, path, source: primary.source };
    log(`archive preview -> ${path}`);
  }

  const output = {
    archivePreview,
    artist,
    bpm: outputBpm,
    bpmConfidence: bestBpm?.tempo.bpmConfidence ?? primary.tempo.bpmConfidence,
    bpmSource,
    features: {
      centroidHz: primary.spec.centroidHz,
      highRatio: primary.spec.highRatio,
      midFlatness: primary.spec.midFlatness,
      onsetRate: primary.tempo.onsetRate,
      subBassRatio: primary.spec.subBassRatio,
    },
    key: reliableKey,
    keyConfidence: bestKey.key.confidence,
    keySource: reliableKey ? bestKey.source : null,
    previews: analyses.map((a) => ({
      bpm: a.tempo.bpm,
      bpmConfidence: a.tempo.bpmConfidence,
      keyConfidence: a.key.confidence,
      source: a.source,
    })),
    title,
  };

  console.log(JSON.stringify(output, null, 2));
}
