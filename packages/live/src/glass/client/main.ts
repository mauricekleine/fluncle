import { type ShowState } from "../../contract.ts";
import { type BloomConfig } from "../glsl-runtime.ts";
import { DEFAULT_BLOOM } from "../glsl-runtime.ts";
import {
  FlashLimiter,
  FlashMonitor,
  isSaturatedRed,
  redValue,
  relativeLuminance,
} from "../flash-limiter.ts";
import {
  bindingsByGroup,
  GROUP_LABEL,
  KEY_GROUPS,
  type KeybindingId,
  keyToBinding,
} from "../keybindings.ts";
import { DropDetector, DropEnvelope } from "../drop-envelope.ts";
import { type Scene } from "../scene-extract.ts";
import { settleGain } from "../settle.ts";
import { BridgeClient } from "./bridge.ts";
import { Dsp, MIC_CONSTRAINTS } from "./dsp.ts";
import { GlassPipeline } from "./pipeline.ts";

type PlanItem = {
  scenePalette?: string[];
  logId: string;
  title: string;
  artists: string[];
  bpm?: number | null;
  foundAt: string | null;
  palette: {
    background?: string;
    accent?: string;
    glow?: string;
    ink?: string;
    swatches?: string[];
  } | null;
  seed: number | null;
  durationMs: number | null;
  videoVehicle: string | null;
  replay: Scene;
};

const CANON: number[][] = [
  [0.035, 0.039, 0.043],
  [1.0, 0.42, 0.34],
  [0.96, 0.72, 0.0],
  [0.957, 0.918, 0.843],
];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const err = (m: string): void => {
  $("err").textContent = m;
};

function hexToRgb(h?: string): number[] | null {
  if (!h) {
    return null;
  }
  h = h.replace("#", "");
  if (h.length === 3) {
    h = h
      .split("")
      .map((c) => c + c)
      .join("");
  }
  const n = parseInt(h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function warmDarkClamp(rgb: number[] | null): number[] {
  if (!rgb) {
    return CANON[0].slice();
  }
  const cap = 0.11;
  const mx = Math.max(rgb[0], rgb[1], rgb[2]);
  const k = mx > cap ? cap / mx : 1;
  return [rgb[0] * k, rgb[1] * k, rgb[2] * k];
}
function paletteFromEntry(e: PlanItem): number[][] {
  const P = e.palette;
  if (!P) {
    return CANON.map((c) => c.slice());
  }
  const bg = warmDarkClamp(hexToRgb(P.background));
  const accent = hexToRgb(P.accent) || CANON[1];
  const glow = hexToRgb(P.glow) || CANON[2];
  return [bg, accent.map((c) => c * 0.5), accent, glow];
}
function paletteReplay(e: PlanItem): number[][] {
  const S = e.scenePalette;
  if (S && S.length >= 4) {
    return [0, 1, 2, 3].map((i) => hexToRgb(S[i]) || CANON[i].slice());
  }
  const P = e.palette;
  if (!P) {
    return CANON.map((c) => c.slice());
  }
  return [
    hexToRgb(P.background) || CANON[0],
    hexToRgb(P.accent) || CANON[1],
    hexToRgb(P.glow) || CANON[2],
    hexToRgb(P.ink) || hexToRgb(P.glow) || CANON[3],
  ];
}
function flat(stops: number[][]): number[] {
  return ([] as number[]).concat(stops[0], stops[1], stops[2], stops[3]);
}
function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function vehicleToScene(tag: string | null | undefined): number {
  if (!tag) {
    return -1;
  }
  const t = tag.toLowerCase();
  if (/caustic|liquid|ripple|refract|glass|water|crystal|iridescent|thin-film|film|veil/.test(t)) {
    return 0;
  }
  if (/filament|vein|wire|dendrite|weft|sinew|thread|web|strand|neuro|nerve/.test(t)) {
    return 1;
  }
  if (
    /roil|smoke|cloud|field|drape|bloom|swarm|murmur|spindrift|flux|drift|haze|plume|mist|billow|dust|vapor|fog/.test(
      t,
    )
  ) {
    return 2;
  }
  return -1;
}
const vehName = (i: number): string =>
  i === 0 ? "caustic" : i === 1 ? "neuro" : i === 2 ? "roil" : "hash";

const canvas = $("c") as HTMLCanvasElement;
let pipeline: GlassPipeline;
try {
  pipeline = new GlassPipeline(canvas);
} catch (e) {
  err("WebGL2 init failed: " + (e as Error).message);
  throw e;
}
const dsp = new Dsp();
const limiter = new FlashLimiter();
const monitor = new FlashMonitor();
const quadrantMonitors = [
  new FlashMonitor(),
  new FlashMonitor(),
  new FlashMonitor(),
  new FlashMonitor(),
];
const bridge = new BridgeClient();

const dropEnv = new DropEnvelope();
const dropDetector = new DropDetector();
let lastDropValue = 0;

let PLAN: PlanItem[] = [];
let pointer = -1;
let scene = 0;
let sceneTarget = 0;
let autoMorph = false;
let dipped = false;
let dipT = 0;
let renderScale = 1;
let palCur = flat(CANON.map((c) => c.slice()));
let palTar = flat(CANON.map((c) => c.slice()));
let palCurR = flat(CANON.map((c) => c.slice()));
let palTarR = flat(CANON.map((c) => c.slice()));
let seedCur = 0;
let seedTar = 0;
let seedRawCur = 0;
let seedRawTar = 0;
let holdCur = 0;
let intensity = 1.0;
let manualHold = false;
let blackoutEngaged = false;
let silenceHold = false;
let blackoutTimer: ReturnType<typeof setTimeout> | null = null;
let silentSince = 0;
let replayEnabled = true;
let replayActive = false;
let replayFade = 0;

let arrivalToken = 0;
let arriveMs = 0;
let replayExpectedLenMs = 300000;
let bloomEnabled = true;
let currentBloom: BloomConfig | null = null;
let worldStatus = "world: —";
let outputTripCooldownUntilMs = 0;
let lastReadbackLum: number | null = null;
let lastReadbackRed: { value: number; saturated: boolean } | null = null;
let smokeResult = "not run";

const PARAMS = new URLSearchParams(location.search);
const settleGuardOn = !PARAMS.has("noSettle");
const traceOn = PARAMS.has("trace");
let traceLastMs = 0;

function foundStr(iso: string | null): string {
  if (!iso) {
    return "";
  }
  const d = new Date(iso);
  if (isNaN(d.getTime())) {
    return "";
  }
  return "Found " + MONTHS[d.getUTCMonth()] + " " + d.getUTCDate();
}
let plateVisible = true;
function showPlate(e: PlanItem): void {
  if (!plateVisible) {
    return;
  }
  $("p-coord").textContent = e.logId;
  $("p-title").textContent = e.title || "";
  $("p-artist").textContent = (e.artists || []).join(", ");
  const f = foundStr(e.foundAt);
  const fe = $("p-found");
  fe.textContent = f;
  fe.style.display = f ? "block" : "none";
  $("plate").classList.add("show");
}

function arrive(idx: number): void {
  if (!PLAN.length) {
    return;
  }
  pointer = ((idx % PLAN.length) + PLAN.length) % PLAN.length;
  const e = PLAN[pointer];
  palTar = flat(paletteFromEntry(e));
  palTarR = flat(paletteReplay(e));
  seedTar = ((e.seed || 0) % 100000) / 100000;
  seedRawTar = e.seed || 0;

  if (settleGuardOn) {
    seedRawCur = seedRawTar;
  }
  autoMorph = false;
  manualHold = false;
  arriveMs = performance.now();
  traceLastMs = 0;
  replayExpectedLenMs = e.durationMs || 300000;

  dropEnv.reset();
  dropDetector.reset();
  dsp.setBpm(e.bpm);

  const token = ++arrivalToken;
  const rp = e.replay;
  const vehScene = vehicleToScene(e.videoVehicle);

  const toDefault = (suffix: string): void => {
    replayActive = false;
    pipeline.disposeReplay();
    currentBloom = null;
    sceneTarget = vehScene >= 0 ? vehScene : hashStr(e.logId) % 3;
    worldStatus = `world: default[${vehName(vehScene)}]${suffix}`;
  };

  const activateReplay = (): void => {
    replayActive = true;
    currentBloom = rp?.bloom ?? null;
    sceneTarget = hashStr(e.logId) % 3;

    if (rp?.usesDrop && !dsp.hasLiveAudio) {
      dropEnv.triggerArc(arriveMs, e.durationMs ?? undefined, rp.dropShape);
    }
    const layers = rp && rp.layers.length > 1 ? `${rp.layers.length} layers · ` : "";
    const tex = rp && rp.textures.length > 0 ? `${rp.textures.length} tex · ` : "";
    const arc = rp?.usesDrop ? "drop-arc · " : "";
    worldStatus = `world: replayed (own shader) · ${arc}${layers}${tex}${rp?.customUniforms.length ?? 0} custom u`;
    updateHud();
  };

  if (replayEnabled && rp?.replayable && rp.layers.length > 0) {
    try {
      pipeline.setReplay(rp.layers);
    } catch (ex) {
      err("replay compile [" + e.logId + "]: " + (ex as Error).message);
      toDefault(" (replay FAILED to compile — free fallback)");
      showPlate(e);
      updateHud();
      return;
    }
    if (pipeline.replayNeedsTextures) {
      replayActive = false;
      currentBloom = null;
      sceneTarget = vehScene >= 0 ? vehScene : hashStr(e.logId) % 3;
      worldStatus = `world: loading plate… (${rp.textures.length} tex)`;
      pipeline
        .loadReplayTextures()
        .then(() => {
          if (token === arrivalToken) {
            activateReplay();
          }
        })
        .catch((ex: unknown) => {
          if (token !== arrivalToken) {
            return;
          }
          err("plate load [" + e.logId + "]: " + String(ex));
          toDefault(" (plate textures unavailable — free fallback)");
          updateHud();
        });
    } else {
      activateReplay();
    }
  } else {
    toDefault(rp?.replayable ? "" : ` (reason: ${rp?.reason || "n/a"})`);
  }

  const next = PLAN[(pointer + 1) % PLAN.length];
  const nextUrls = (next?.replay?.textures ?? []).flatMap((t) => (t.url ? [t.url] : []));
  if (nextUrls.length > 0) {
    pipeline.prefetchTextures(nextUrls);
  }

  showPlate(e);
  updateHud();
}

const HANDLERS: Record<KeybindingId, (ev: KeyboardEvent) => void> = {
  advance: (ev) => {
    ev.preventDefault();
    arrive(pointer < 0 ? 0 : pointer + 1);
    bridge.send({ cmd: "advance" });
  },
  auto: () => {
    autoMorph = !autoMorph;
  },
  blackout: () => {
    if (blackoutEngaged) {
      blackoutEngaged = false;
      bridge.send({ cmd: "blackout", on: false });
      updateHud();
    } else if (!blackoutTimer) {
      $("plate").classList.add("blackarm");
      blackoutTimer = setTimeout(() => {
        blackoutEngaged = true;
        blackoutTimer = null;
        $("plate").classList.remove("blackarm");
        bridge.send({ cmd: "blackout", on: true });
        updateHud();
      }, 360);
    }
  },
  bloom: () => {
    bloomEnabled = !bloomEnabled;
    updateHud();
  },
  demo: () => {
    demo();
  },
  holding: () => {
    manualHold = !manualHold;
  },
  hud: () => {
    const el = $("hud");
    el.style.display = el.style.display === "none" ? "block" : "none";
  },
  intensity: (ev) => {
    if (ev.key === "-" || ev.key === "_") {
      intensity = Math.max(0.4, +(intensity - 0.1).toFixed(2));
    } else {
      intensity = Math.min(1.6, +(intensity + 0.1).toFixed(2));
    }
    bridge.send({ cmd: "intensity", value: intensity });
    updateHud();
  },
  keys: () => {
    toggleKeysOverlay();
  },
  lowLatency: () => {
    dsp.lowLatency = !dsp.lowLatency;
    updateHud();
  },
  plate: () => {
    plateVisible = !plateVisible;
    const el = document.getElementById("plate");
    if (el) {
      el.classList.toggle("show", plateVisible && el.textContent !== "");
    }
  },
  replay: () => {
    replayEnabled = !replayEnabled;
    if (pointer >= 0) {
      arrive(pointer);
    }
  },
  reveal: () => {
    dropEnv.fireReveal(performance.now());
    updateHud();
  },
  rewind: (ev) => {
    ev.preventDefault();
    arrive(pointer < 0 ? 0 : pointer - 1);
    bridge.send({ cmd: "rewind" });
  },
  scale: () => {
    renderScale = renderScale === 1 ? 0.75 : renderScale === 0.75 ? 0.5 : 1;
  },
  smoke: () => {
    smokeResult = "running…";
    updateHud();
    pipeline.loseContextForSmoke();
    setTimeout(() => pipeline.restoreContextForSmoke(), 500);
  },
  vehicle: (ev) => {
    const v = +ev.key - 1;
    sceneTarget = v;
    autoMorph = false;
    replayActive = false;
    arrivalToken++;
    pipeline.disposeReplay();
    worldStatus = "world: default[" + vehName(v) + "] (manual vehicle)";
    updateHud();
  },
};
const BY_KEY = keyToBinding();
addEventListener("keydown", (ev: KeyboardEvent) => {
  if (ev.key === "Escape") {
    if (keysOverlayOpen) {
      closeKeysOverlay();
    }
    return;
  }
  const binding = BY_KEY.get(ev.key);
  if (!binding) {
    return;
  }

  HANDLERS[binding.id](ev);
});
addEventListener("keyup", (ev: KeyboardEvent) => {
  if (ev.key === "b" && blackoutTimer) {
    clearTimeout(blackoutTimer);
    blackoutTimer = null;
    $("plate").classList.remove("blackarm");
  }
});

let keysOverlayOpen = false;
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function buildKeysOverlay(): void {
  $("keys-grid").innerHTML = KEY_GROUPS.map((g) => {
    const rows = bindingsByGroup(g)
      .map(
        (b) =>
          `<div class="krow"><span class="k">${escapeHtml(b.label)}</span>` +
          `<span class="a">${escapeHtml(b.action)}</span></div>`,
      )
      .join("");
    return `<div class="kgroup"><div class="khead">${escapeHtml(GROUP_LABEL[g])}</div>${rows}</div>`;
  }).join("");
}
function openKeysOverlay(): void {
  keysOverlayOpen = true;
  $("keys").classList.add("show");
}
function closeKeysOverlay(): void {
  keysOverlayOpen = false;
  $("keys").classList.remove("show");
}
function toggleKeysOverlay(): void {
  if (keysOverlayOpen) {
    closeKeysOverlay();
  } else {
    openKeysOverlay();
  }
}
buildKeysOverlay();

canvas.addEventListener(
  "webglcontextlost",
  (e) => {
    e.preventDefault();
    smokeResult = "lost…";
    updateHud();
  },
  false,
);
canvas.addEventListener(
  "webglcontextrestored",
  () => {
    pipeline.rebuild();
    replayActive = false;
    if (pointer >= 0) {
      arrive(pointer);
    }
    smokeResult = "restored OK";
    updateHud();
  },
  false,
);

const t0 = performance.now();
let fps = 0;
let fpsAcc = 0;
let fpsT = performance.now();
let renderFrame = 0;

function updateAutomaticScene(a: ReturnType<typeof dsp.update>, now: number): void {
  if (!autoMorph || a.swell < 0.08) {
    return;
  }
  if (a.energy < a.swell * 0.45 && !dipped) {
    dipped = true;
    dipT = now;
  }
  if (dipped && a.energy > a.swell * 1.15 && now - dipT > 2) {
    dipped = false;
    sceneTarget = (sceneTarget + 1) % 3;
  }
}

function updateSilenceHold(a: ReturnType<typeof dsp.update>, nowMs: number): void {
  if (a.energy < 0.03 && a.swell < 0.03) {
    if (!silentSince) {
      silentSince = nowMs;
    }
    if (nowMs - silentSince > 5000) {
      silenceHold = true;
    }
    return;
  }
  silentSince = 0;
  silenceHold = false;
}

const OUTPUT_TRIP_COOLDOWN_MS = 1500;

function updateOutputMonitor(nowMs: number): void {
  const sample = pipeline.pollReadback();
  if (!sample) {
    return;
  }
  const [mr, mg, mb] = sample.mean;
  lastReadbackLum = relativeLuminance(mr, mg, mb);
  lastReadbackRed = {
    saturated: isSaturatedRed(mr, mg, mb),
    value: redValue(mr, mg, mb),
  };

  let tripped = false;
  let maxGeneral = 0;
  let maxRed = 0;

  const globalMeasurement = monitor.push(nowMs, mr, mg, mb);
  maxGeneral = Math.max(maxGeneral, globalMeasurement.general);
  maxRed = Math.max(maxRed, globalMeasurement.red);
  if (globalMeasurement.tripped) {
    tripped = true;
  }

  for (let q = 0; q < 4; q++) {
    const [qr, qg, qb] = sample.quadrants[q];
    const qm = quadrantMonitors[q].push(nowMs, qr, qg, qb);
    maxGeneral = Math.max(maxGeneral, qm.general);
    maxRed = Math.max(maxRed, qm.red);
    if (qm.tripped) {
      tripped = true;
    }
  }

  if (tripped) {
    outputTripCooldownUntilMs = nowMs + OUTPUT_TRIP_COOLDOWN_MS;
    console.warn(
      `[flash] output-side trip at ${nowMs.toFixed(0)}ms (general ${maxGeneral}, red ${maxRed}) → holding`,
    );
  }
}

let lastFrameMs = performance.now();

function frame(): void {
  const nowMs = performance.now();
  const now = (nowMs - t0) / 1000;
  const dtSec = Math.min(0.1, Math.max(1 / 240, (nowMs - lastFrameMs) / 1000));
  lastFrameMs = nowMs;
  renderFrame++;
  const a = dsp.update(nowMs);

  updateAutomaticScene(a, now);

  updateSilenceHold(a, nowMs);

  updateOutputMonitor(nowMs);

  const fallbackLum = Math.min(1, (0.2 + a.energy * 0.55 + a.kick * 0.2) * intensity);
  const limiterLum = lastReadbackLum !== null ? Math.min(1, lastReadbackLum) : fallbackLum;
  const accentR = palCur[6];
  const accentG = palCur[7];
  const accentB = palCur[8];
  const redProxy = lastReadbackRed ?? {
    saturated: isSaturatedRed(accentR, accentG, accentB),
    value: redValue(accentR, accentG, accentB) * limiterLum,
  };
  const fr = limiter.push(nowMs, limiterLum, redProxy);
  const rg = intensity * fr.scalar;
  const cl = (x: number): number => Math.min(1, Math.max(0, x * rg));

  const outputCooling = nowMs < outputTripCooldownUntilMs;
  const holdTarget = blackoutEngaged || manualHold || silenceHold || outputCooling ? 1 : 0;
  holdCur += (holdTarget - holdCur) * (1 - Math.exp(-dtSec / 0.27));

  const wrap = (sceneTarget + 3 - (scene % 3)) % 3;
  scene += (wrap <= 1.5 ? wrap : wrap - 3) * (1 - Math.exp(-dtSec / 0.82));
  if (scene < 0) {
    scene += 3;
  }

  const palAlpha = 1 - Math.exp(-dtSec / 0.47);
  for (let i = 0; i < 12; i++) {
    palCur[i] += (palTar[i] - palCur[i]) * palAlpha;
    palCurR[i] += (palTarR[i] - palCurR[i]) * palAlpha;
  }
  seedCur += (seedTar - seedCur) * palAlpha;
  seedRawCur += (seedRawTar - seedRawCur) * (1 - Math.exp(-dtSec / 0.27));

  const fadeTarget = replayActive ? 1 : 0;
  replayFade += (fadeTarget - replayFade) * (1 - Math.exp(-dtSec / 0.32));
  const effFade = replayFade * (1 - holdCur);

  const tw = Math.round(innerWidth * Math.min(devicePixelRatio, 2) * renderScale);
  const th = Math.round(innerHeight * Math.min(devicePixelRatio, 2) * renderScale);
  pipeline.resize(Math.max(2, tw), Math.max(2, th));

  const basePalette = new Float32Array(palCur);
  const replayPalette = new Float32Array(palCurR);
  const dwellSec = (nowMs - arriveMs) / 1000;

  const settle = settleGuardOn ? settleGain(nowMs - arriveMs) : 1;
  const rx = (x: number): number => Math.min(1, Math.max(0, cl(x) * settle));
  const sw = Math.min(1, Math.max(0, a.swell * intensity * settle));
  const progress = Math.min((nowMs - arriveMs) / replayExpectedLenMs, 1);

  if (
    dropDetector.observe(nowMs, a.energy, {
      bass: a.bass,
      flux: a.flux,
      muted: blackoutEngaged || silenceHold,
    })
  ) {
    dropEnv.fireReveal(nowMs);
    console.warn(`[drop] detector fired at ${nowMs.toFixed(0)}ms → reveal`);
  }
  const bassRx = rx(a.bass);
  const energyRx = rx(a.energy);
  const kickRx = rx(a.kick);
  lastDropValue = dropEnv.value(nowMs, a.drop * settle);
  const buildValue = dropEnv.build(nowMs, kickRx);
  const dropStateValue = dropEnv.dropState(nowMs, bassRx, energyRx);

  const bloomCfg = !bloomEnabled ? null : replayActive ? currentBloom : DEFAULT_BLOOM;

  pipeline.render(
    {
      bass: bassRx,
      energy: energyRx,
      holding: holdCur,
      kick: kickRx,
      mid: rx(a.mid),
      palette: basePalette,
      scene: scene % 3,
      seed: seedCur,
      swell: sw,
      time: now,
      treble: rx(a.treble),
    },
    replayActive
      ? {
          active: true,
          fade: effFade,
          inputs: {
            air: rx(a.air),
            audioHit: rx(a.audioHit),
            bass: bassRx,
            bassFast: rx(a.bassFast),
            beatPulse: rx(a.beatPulse),
            build: buildValue,
            downbeatPulse: rx(a.downbeatPulse),
            drop: lastDropValue,
            dropState: dropStateValue,
            dwellSec,
            energy: energyRx,
            energyFast: rx(a.energyFast),
            flux: rx(a.flux),
            kick: kickRx,
            kickHit: rx(a.kickHit),
            mid: rx(a.mid),
            midFast: rx(a.midFast),
            onsetPulse: rx(a.onsetPulse),
            palette: replayPalette,
            progress,
            seedRaw: seedRawCur,
            snareHit: rx(a.snareHit),
            sub: rx(a.sub),
            swell: sw,
            time: now,
            treble: rx(a.treble),
            trebleFast: rx(a.trebleFast),
          },
        }
      : null,
    bloomCfg,
  );

  if (traceOn && arriveMs > 0 && nowMs - arriveMs <= 6000 && nowMs - traceLastMs >= 100) {
    traceLastMs = nowMs;
    const ls = limiter.status(nowMs);
    const it0 = pipeline.debugIntegrators()[0] ?? null;
    console.log(
      "[trace] " +
        JSON.stringify({
          bass: +a.bass.toFixed(3),
          bassFast: +a.bassFast.toFixed(3),
          drop: +a.drop.toFixed(3),
          eases: ls.eases,
          energy: +a.energy.toFixed(3),
          gen: ls.generalCount,
          intPos: it0 ? +it0.pos.toFixed(3) : null,
          intStep: it0 ? +it0.step.toFixed(4) : null,
          kick: +a.kick.toFixed(3),
          mid: +a.mid.toFixed(3),
          progress: +progress.toFixed(4),
          red: ls.redCount,
          seedCur: +seedRawCur.toFixed(1),
          seedTar: +seedRawTar.toFixed(1),
          settle: +settle.toFixed(3),
          swell: +a.swell.toFixed(3),
          t: +((nowMs - arriveMs) / 1000).toFixed(2),
          treble: +a.treble.toFixed(3),
        }),
    );
  }

  bridge.heartbeat(nowMs, renderFrame);
  bridge.mel(nowMs, dsp.melFrame(), a.rms);

  fpsAcc++;
  if (nowMs - fpsT >= 500) {
    fps = Math.round((fpsAcc * 1000) / (nowMs - fpsT));
    fpsAcc = 0;
    fpsT = nowMs;
    updateHud();
    const dropTag = dropEnv.revealActive
      ? " [reveal]"
      : dropEnv.arcActive
        ? " [arc]"
        : dropDetector.isArmed
          ? " [armed]"
          : "";
    $("meters").textContent =
      `bass ${a.bass.toFixed(2)}  mid ${a.mid.toFixed(2)}  treble ${a.treble.toFixed(2)}  kick ${a.kick.toFixed(2)}  swell ${a.swell.toFixed(2)}  drop ${lastDropValue.toFixed(2)}${dropTag}`;
  }
  requestAnimationFrame(frame);
}

let deviceName = "—";
function updateHud(): void {
  const hi = $("hudinfo");
  let planLine: string;
  if (!PLAN.length) {
    planLine = "plan: (loading)";
  } else if (pointer < 0) {
    planLine = "plan: uncharted · press → for " + PLAN[0].title;
  } else {
    const nx = PLAN[(pointer + 1) % PLAN.length];
    planLine = `track ${pointer + 1}/${PLAN.length} · ${PLAN[pointer].title}  → next ${nx.title}`;
  }
  const rest = blackoutEngaged
    ? "BLACKOUT"
    : manualHold
      ? "holding"
      : silenceHold
        ? "silence-hold"
        : performance.now() < outputTripCooldownUntilMs
          ? "flash-hold"
          : "live";
  const ls = limiter.status(performance.now());
  const limiterLine = `limiter: armed · gen ${ls.generalCount}/3 red ${ls.redCount}/3 · eases ${ls.eases} · out-trips ${monitor.tripCount}`;
  const bridgeLine = `bridge: ${bridge.status}  ·  smoke: ${smokeResult}`;
  hi.textContent =
    planLine +
    "\n" +
    `dev ${deviceName}  ·  ${fps}fps  ·  scene ${(scene % 3).toFixed(1)}${autoMorph ? " auto" : ""}  ·  intensity ${intensity.toFixed(1)}  ·  ${rest}  ·  dsp: ${dsp.lowLatency ? "low-latency" : "legacy"}${replayEnabled ? "" : "  ·  replay OFF"}${bloomEnabled ? "" : "  ·  bloom OFF"}` +
    "\n" +
    limiterLine +
    "\n" +
    bridgeLine;
  const w = $("world");
  w.textContent = worldStatus;
  w.className = replayActive ? "rep" : "dim";
}

let lastBridgePointer = -1;
let pendingBridgePointer: number | null = null;
function applyBridgePointer(p: number): void {
  if (p === lastBridgePointer) {
    return;
  }
  if (p >= 0 && p < PLAN.length) {
    lastBridgePointer = p;
    pendingBridgePointer = null;
    arrive(p);
  } else if (p >= 0) {
    pendingBridgePointer = p;
  }
}

let lastPlanSource: "bridge" | "local" | null = null;
async function loadPlan(): Promise<void> {
  try {
    const res = await fetch("/plan");
    const list = (await res.json()) as PlanItem[];
    PLAN = list || [];
    lastPlanSource = res.headers.get("x-plan-source") === "bridge" ? "bridge" : "local";
    console.log(
      lastPlanSource === "bridge"
        ? `plan: ${PLAN.length} findings via the bridge`
        : `plan: ${PLAN.length} findings, local fixture — no bridge`,
    );
    updateHud();
    if (pendingBridgePointer !== null) {
      applyBridgePointer(pendingBridgePointer);
    }
  } catch (e) {
    err("plan load failed: " + e);
  }
}

bridge.onState = (s: ShowState): void => {
  applyBridgePointer(s.plan.pointer);
  let changed = false;
  if (blackoutEngaged !== s.blackout) {
    blackoutEngaged = s.blackout;
    changed = true;
  }
  if (Number.isFinite(s.intensity)) {
    const nextIntensity = Math.min(1.6, Math.max(0.4, s.intensity));
    if (Math.abs(intensity - nextIntensity) > 1e-3) {
      intensity = nextIntensity;
      changed = true;
    }
  }
  if (changed) {
    updateHud();
  }
};
bridge.onStatus = (s): void => {
  if (s === "live" && lastPlanSource === "local") {
    void loadPlan();
  }
  updateHud();
};
bridge.connect();
void loadPlan();

frame();

let currentDeviceId: string | undefined;
async function listDevices(): Promise<void> {
  const sel = $("devices") as HTMLSelectElement;
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === "audioinput",
  );
  sel.innerHTML = devs
    .map((d) => `<option value='${d.deviceId}'>${d.label || "input"}</option>`)
    .join("");
  const pick =
    devs.find((d) => /m-track/i.test(d.label)) ||
    devs.find((d) => /usb audio/i.test(d.label)) ||
    devs.find((d) => /blackhole/i.test(d.label));
  if (pick) {
    sel.value = pick.deviceId;
  }
}
async function acquire(deviceId?: string): Promise<void> {
  await dsp.ctx.resume();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { deviceId: deviceId ? { exact: deviceId } : undefined, ...MIC_CONSTRAINTS },
  });
  dsp.connect(stream);
  dropEnv.clearArc();
  currentDeviceId = deviceId;
  const track = stream.getAudioTracks()[0];

  track.addEventListener("ended", () => {
    err("audio device lost — reacquiring…");
    silenceHold = true;

    reacquireLoop().catch((e: unknown) => err("audio reacquire failed: " + String(e)));
  });
}
let reacquiring = false;
async function reacquireLoop(): Promise<void> {
  if (reacquiring) {
    return;
  }
  reacquiring = true;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await acquire(currentDeviceId);
      err("");
      silenceHold = false;
      reacquiring = false;
      return;
    } catch {
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
  reacquiring = false;
}
navigator.mediaDevices.addEventListener("devicechange", () => {
  listDevices().catch(() => undefined);
});
($("live") as HTMLButtonElement).onclick = async (): Promise<void> => {
  const sel = $("devices") as HTMLSelectElement;
  await acquire(sel.value || undefined);
  await listDevices();
  deviceName = (sel.options[sel.selectedIndex] || { text: "input" }).text || "input";
  updateHud();
};
listDevices().catch(() => undefined);

let demoOn = false;
function demo(): void {
  if (demoOn) {
    return;
  }
  demoOn = true;
  dsp.markLiveAudio();
  dropEnv.clearArc();

  dsp.ctx.resume().catch((e: unknown) => err("audio context resume failed: " + String(e)));
  deviceName = "demo beat";
  updateHud();
  const AC = dsp.ctx;
  const bus = AC.createGain();
  bus.gain.value = 0.9;
  bus.connect(dsp.analyserNode);
  bus.connect(dsp.fastAnalyserNode);
  const out = AC.createGain();
  out.gain.value = 0.4;
  bus.connect(out);
  out.connect(AC.destination);
  const beat = 60 / 174;
  const kickAt = (t: number): void => {
    const o = AC.createOscillator();
    const g = AC.createGain();
    o.frequency.setValueAtTime(140, t);
    o.frequency.exponentialRampToValueAtTime(45, t + 0.09);
    g.gain.setValueAtTime(1, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
    o.connect(g);
    g.connect(bus);
    o.start(t);
    o.stop(t + 0.25);
  };
  const hatAt = (t: number): void => {
    const b = AC.createBufferSource();
    const g = AC.createGain();
    const f = AC.createBiquadFilter();
    const buf = AC.createBuffer(1, 2205, AC.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) {
      d[i] = Math.random() * 2 - 1;
    }
    b.buffer = buf;
    f.type = "highpass";
    f.frequency.value = 6000;
    g.gain.setValueAtTime(0.25, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    b.connect(f);
    f.connect(g);
    g.connect(bus);
    b.start(t);
  };
  let bar = 0;
  setInterval(
    () => {
      const t = AC.currentTime + 0.05;
      const inBreak = bar % 16 >= 12;
      if (!inBreak) {
        kickAt(t);
        kickAt(t + beat * 2.5);
        for (let i = 0; i < 4; i++) {
          hatAt(t + beat * i + beat / 2);
        }
      }
      bar++;
    },
    beat * 4 * 1000,
  );
}
($("demo") as HTMLButtonElement).onclick = demo;
