const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

export function linearizeChannel(c: number): number {
  const x = c <= 0 ? 0 : c >= 1 ? 1 : c;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

export function encodeSrgbChannel(linear: number): number {
  const x = linear <= 0 ? 0 : linear >= 1 ? 1 : linear;
  return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

export function applyBlitGain(
  r: number,
  g: number,
  b: number,
  gain: number,
): [number, number, number] {
  const k = gain <= 0 ? 0 : gain >= 1 ? 1 : gain;
  if (k >= 0.9999) {
    return [r, g, b];
  }
  return [
    encodeSrgbChannel(linearizeChannel(r) * k),
    encodeSrgbChannel(linearizeChannel(g) * k),
    encodeSrgbChannel(linearizeChannel(b) * k),
  ];
}

export function sameFrameRedProxy(
  palette: readonly number[],
  lum: number,
): { value: number; saturated: boolean } {
  const clampedLum = lum <= 0 ? 0 : lum >= 1 ? 1 : lum;
  let bestValue = 0;
  let bestSaturated = false;
  for (let i = 0; i < 4; i++) {
    const r = palette[i * 3] ?? 0;
    const g = palette[i * 3 + 1] ?? 0;
    const b = palette[i * 3 + 2] ?? 0;
    const rv = redValue(r, g, b) * clampedLum;
    const sat = isSaturatedRed(r, g, b);
    if ((sat && !bestSaturated) || (sat === bestSaturated && rv > bestValue)) {
      bestValue = rv;
      bestSaturated = sat;
    }
  }
  return { saturated: bestSaturated, value: bestValue };
}

export function relativeLuminance(r: number, g: number, b: number): number {
  return LUMA_R * linearizeChannel(r) + LUMA_G * linearizeChannel(g) + LUMA_B * linearizeChannel(b);
}

export function redSaturation(r: number, g: number, b: number): number {
  const sum = r + g + b;
  return sum <= 1e-6 ? 0 : r / sum;
}

export function isSaturatedRed(r: number, g: number, b: number): boolean {
  return redSaturation(r, g, b) >= RED_SATURATION_GATE;
}

export function redValue(r: number, g: number, b: number): number {
  return Math.max(0, linearizeChannel(r) - linearizeChannel(g) - linearizeChannel(b));
}

export const GENERAL_DELTA = 0.1;

export const DARK_CEILING = 0.8;

export const RED_SATURATION_GATE = 0.8;

export const RED_DELTA = 20 / 320;

export const MAX_FLASHES_PER_SECOND = 3;

export const FLASH_WINDOW_MS = 1000;

export const MIN_TRANSITION_MS = 280;

export type QualifyMode = "darker" | "either";

export type PairObservation = {
  flashCompleted: boolean;

  countInWindow: number;
};

export class OpposingPairCounter {
  readonly deltaThreshold: number;
  readonly windowMs: number;
  readonly maxPerWindow: number;
  readonly qualifyMode: QualifyMode;

  private pivotV = 0;
  private pivotGate = false;
  private curDir: -1 | 0 | 1 = 0;
  private curExtremeV = 0;
  private curExtremeGate = false;

  private pendingHalf: -1 | 0 | 1 = 0;
  private flashes: number[] = [];
  private started = false;

  constructor(opts: {
    deltaThreshold: number;
    qualifyMode: QualifyMode;
    windowMs?: number;
    maxPerWindow?: number;
  }) {
    this.deltaThreshold = opts.deltaThreshold;
    this.qualifyMode = opts.qualifyMode;
    this.windowMs = opts.windowMs ?? FLASH_WINDOW_MS;
    this.maxPerWindow = opts.maxPerWindow ?? MAX_FLASHES_PER_SECOND;
  }

  reset(): void {
    this.pivotV = 0;
    this.pivotGate = false;
    this.curDir = 0;
    this.curExtremeV = 0;
    this.curExtremeGate = false;
    this.pendingHalf = 0;
    this.flashes = [];
    this.started = false;
  }

  private prune(tMs: number): void {
    const cutoff = tMs - this.windowMs;
    while (this.flashes.length > 0 && this.flashes[0] <= cutoff) {
      this.flashes.shift();
    }
  }

  countInWindow(tMs: number): number {
    const cutoff = tMs - this.windowMs;
    let n = 0;
    for (let i = this.flashes.length - 1; i >= 0; i--) {
      if (this.flashes[i] > cutoff) {
        n++;
      } else {
        break;
      }
    }
    return n;
  }

  private pairGateOk(aV: number, aGate: boolean, bV: number, bGate: boolean): boolean {
    if (this.qualifyMode === "either") {
      return aGate || bGate;
    }

    return aV <= bV ? aGate : bGate;
  }

  private registerTransition(sign: -1 | 1, tMs: number): void {
    if (this.pendingHalf === 0) {
      this.pendingHalf = sign;
      return;
    }
    if (this.pendingHalf === -sign) {
      this.flashes.push(tMs);
      this.prune(tMs);
      this.pendingHalf = 0;
      return;
    }

    this.pendingHalf = sign;
  }

  observe(tMs: number, v: number, gate: boolean): PairObservation {
    this.prune(tMs);
    if (!this.started) {
      this.pivotV = v;
      this.pivotGate = gate;
      this.curExtremeV = v;
      this.curExtremeGate = gate;
      this.curDir = 0;
      this.started = true;
      return { countInWindow: this.flashes.length, flashCompleted: false };
    }

    const before = this.flashes.length;

    if (this.curDir === 0) {
      if (v > this.pivotV) {
        this.curDir = 1;
        this.curExtremeV = v;
        this.curExtremeGate = gate;
      } else if (v < this.pivotV) {
        this.curDir = -1;
        this.curExtremeV = v;
        this.curExtremeGate = gate;
      }
    } else if (this.curDir === 1) {
      if (v >= this.curExtremeV) {
        this.curExtremeV = v;
        this.curExtremeGate = gate;
      } else if (this.curExtremeV - v >= this.deltaThreshold) {
        if (
          this.curExtremeV - this.pivotV >= this.deltaThreshold &&
          this.pairGateOk(this.pivotV, this.pivotGate, this.curExtremeV, this.curExtremeGate)
        ) {
          this.registerTransition(1, tMs);
        }
        this.pivotV = this.curExtremeV;
        this.pivotGate = this.curExtremeGate;
        this.curDir = -1;
        this.curExtremeV = v;
        this.curExtremeGate = gate;
      }
    } else {
      if (v <= this.curExtremeV) {
        this.curExtremeV = v;
        this.curExtremeGate = gate;
      } else if (v - this.curExtremeV >= this.deltaThreshold) {
        if (
          this.pivotV - this.curExtremeV >= this.deltaThreshold &&
          this.pairGateOk(this.pivotV, this.pivotGate, this.curExtremeV, this.curExtremeGate)
        ) {
          this.registerTransition(-1, tMs);
        }
        this.pivotV = this.curExtremeV;
        this.pivotGate = this.curExtremeGate;
        this.curDir = 1;
        this.curExtremeV = v;
        this.curExtremeGate = gate;
      }
    }

    return {
      countInWindow: this.flashes.length,
      flashCompleted: this.flashes.length > before,
    };
  }
}

export type FlashResult = {
  scalar: number;

  eased: boolean;
  general: { count: number; tripAvoided: boolean };
  red: { count: number; tripAvoided: boolean };
};

export class FlashLimiter {
  private general = new OpposingPairCounter({
    deltaThreshold: GENERAL_DELTA,
    qualifyMode: "darker",
  });
  private red = new OpposingPairCounter({ deltaThreshold: RED_DELTA, qualifyMode: "either" });

  private scalar = 1;
  private lastMs: number | null = null;
  private easeCount = 0;
  private lastEmittedLum = 0;
  private lastEmittedRed = 0;
  private holdLum: number | null = null;
  private holdRed: number | null = null;

  private readonly recoverPerMs = 1 / MIN_TRANSITION_MS;

  reset(): void {
    this.general.reset();
    this.red.reset();
    this.scalar = 1;
    this.lastMs = null;
    this.easeCount = 0;
    this.lastEmittedLum = 0;
    this.lastEmittedRed = 0;
    this.holdLum = null;
    this.holdRed = null;
  }

  get trips(): number {
    return this.easeCount;
  }

  status(tMs: number): { generalCount: number; redCount: number; eases: number } {
    return {
      eases: this.easeCount,
      generalCount: this.general.countInWindow(tMs),
      redCount: this.red.countInWindow(tMs),
    };
  }

  push(tMs: number, lum: number, red?: { value: number; saturated: boolean }): FlashResult {
    const dt = this.lastMs === null ? 16.7 : Math.max(0, tMs - this.lastMs);
    this.lastMs = tMs;

    const gCount = this.general.countInWindow(tMs);
    const rCount = this.red.countInWindow(tMs);
    const atGeneralLimit = gCount >= MAX_FLASHES_PER_SECOND;
    const atRedLimit = rCount >= MAX_FLASHES_PER_SECOND;

    let target = 1;
    let holdCapActive = false;
    if (atGeneralLimit) {
      if (this.holdLum === null) {
        this.holdLum = this.lastEmittedLum;
      }
      if (lum < this.holdLum) {
        this.holdLum = lum;
      }
      const maxAllowedLum = this.holdLum + GENERAL_DELTA * 0.45;
      if (lum > maxAllowedLum && lum > 1e-4) {
        target = Math.min(target, Math.max(0, maxAllowedLum / lum));
        holdCapActive = true;
      }
    } else {
      this.holdLum = null;
    }

    if (atRedLimit && red) {
      if (this.holdRed === null) {
        this.holdRed = this.lastEmittedRed;
      }
      if (red.value < this.holdRed) {
        this.holdRed = red.value;
      }
      const maxAllowedRed = this.holdRed + RED_DELTA * 0.45;
      if (red.value > maxAllowedRed && red.value > 1e-4) {
        target = Math.min(target, Math.max(0, maxAllowedRed / red.value));
        holdCapActive = true;
      }
    } else if (!atRedLimit) {
      this.holdRed = null;
    }

    const eased = holdCapActive && target < 0.9999;
    if (target < this.scalar) {
      this.scalar = target;
    } else if (atGeneralLimit && this.holdLum !== null && lum > 1e-4) {
      const safeFloor = Math.min(target, this.holdLum / lum);
      this.scalar = Math.min(target, Math.max(this.scalar + this.recoverPerMs * dt, safeFloor));
    } else {
      this.scalar = Math.min(target, this.scalar + this.recoverPerMs * dt);
    }
    this.scalar = Math.min(1, Math.max(0, this.scalar));
    if (eased) {
      this.easeCount++;
    }

    const emittedLum = lum * this.scalar;
    this.lastEmittedLum = emittedLum;

    const g = this.general.observe(tMs, emittedLum, emittedLum < DARK_CEILING);
    let r: PairObservation = { countInWindow: rCount, flashCompleted: false };
    if (red) {
      const emittedRed = red.value * this.scalar;
      this.lastEmittedRed = emittedRed;
      r = this.red.observe(tMs, emittedRed, red.saturated);
    }

    return {
      eased,
      general: { count: g.countInWindow, tripAvoided: atGeneralLimit },
      red: { count: r.countInWindow, tripAvoided: atRedLimit },
      scalar: this.scalar,
    };
  }
}

export type MonitorResult = {
  flash: boolean;

  tripped: boolean;
  general: number;
  red: number;
};

export class FlashMonitor {
  private general = new OpposingPairCounter({
    deltaThreshold: GENERAL_DELTA,
    qualifyMode: "darker",
  });
  private red = new OpposingPairCounter({ deltaThreshold: RED_DELTA, qualifyMode: "either" });
  private trips = 0;

  reset(): void {
    this.general.reset();
    this.red.reset();
    this.trips = 0;
  }

  get tripCount(): number {
    return this.trips;
  }

  push(tMs: number, r: number, g: number, b: number): MonitorResult {
    const lum = relativeLuminance(r, g, b);
    const gObs = this.general.observe(tMs, lum, lum < DARK_CEILING);
    const rObs = this.red.observe(tMs, redValue(r, g, b), isSaturatedRed(r, g, b));
    const tripped =
      gObs.countInWindow > MAX_FLASHES_PER_SECOND || rObs.countInWindow > MAX_FLASHES_PER_SECOND;
    if (tripped) {
      this.trips++;
    }
    return {
      flash: gObs.flashCompleted || rObs.flashCompleted,
      general: gObs.countInWindow,
      red: rObs.countInWindow,
      tripped,
    };
  }
}

export type ReadbackRgbSample = {
  mean: [number, number, number];
  quadrants: ReadonlyArray<[number, number, number]>;
};

export type ReadbackVerdict = {
  tripped: boolean;
  maxGeneral: number;
  maxRed: number;
};

export type PreBlitGuardResult = {
  audioScalar: number;
  blitGain: number;
  eased: boolean;
  backstopActive: boolean;
  general: { count: number; tripAvoided: boolean };
  red: { count: number; tripAvoided: boolean };
};

export const OUTPUT_TRIP_COOLDOWN_MS = 1500;
export const OUTPUT_BACKSTOP_GAIN = 0.25;

const GAIN_RECOVERY_WINDOW_MS = 350;
const GAIN_RECOVERY_SAFETY = 0.85;
const RENDERED_PEAK_DECAY_MS = 1000;
const GAIN_HISTORY_LIMIT = 8;

export function computeDriveLuminance(energy: number, kick: number, intensity: number): number {
  const v = (0.2 + energy * 0.55 + kick * 0.2) * intensity;
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export class PreBlitFlashGuard {
  private readonly limiter = new FlashLimiter();
  private readonly monitor = new FlashMonitor();
  private readonly quadrantMonitors = [
    new FlashMonitor(),
    new FlashMonitor(),
    new FlashMonitor(),
    new FlashMonitor(),
  ];
  private backstopUntilMs = Number.NEGATIVE_INFINITY;
  private readonly cooldownMs: number;
  private readonly backstopGain: number;
  private blitGain = 1;
  private lastEvalMs: number | null = null;
  private lastReadbackMs: number | null = null;
  private renderedPreLum = 1;
  private renderedPreRed = 0;
  private renderedRedUntilMs = Number.NEGATIVE_INFINITY;
  private hasReadback = false;
  private gainHistory: Array<{ gain: number; tMs: number }> = [];

  constructor(opts: { cooldownMs?: number; backstopGain?: number } = {}) {
    this.cooldownMs = opts.cooldownMs ?? OUTPUT_TRIP_COOLDOWN_MS;
    this.backstopGain = opts.backstopGain ?? OUTPUT_BACKSTOP_GAIN;
  }

  reset(): void {
    this.limiter.reset();
    this.monitor.reset();
    for (const qm of this.quadrantMonitors) {
      qm.reset();
    }
    this.backstopUntilMs = Number.NEGATIVE_INFINITY;
    this.blitGain = 1;
    this.lastEvalMs = null;
    this.lastReadbackMs = null;
    this.renderedPreLum = 1;
    this.renderedPreRed = 0;
    this.renderedRedUntilMs = Number.NEGATIVE_INFINITY;
    this.hasReadback = false;
    this.gainHistory = [];
  }

  isBackstopActive(nowMs: number): boolean {
    return nowMs < this.backstopUntilMs;
  }

  private estimateRenderedGain(): number {
    if (this.gainHistory.length === 0) {
      return this.blitGain;
    }
    const idx = Math.max(0, this.gainHistory.length - 3);
    return this.gainHistory[idx].gain;
  }

  evaluate(
    nowMs: number,
    lum: number,
    red?: { value: number; saturated: boolean },
  ): PreBlitGuardResult {
    const dt = this.lastEvalMs === null ? 16.7 : Math.max(0, nowMs - this.lastEvalMs);
    this.lastEvalMs = nowMs;
    const clampedLum = lum <= 0 ? 0 : lum >= 1 ? 1 : lum;
    const fr = this.limiter.push(nowMs, clampedLum, red);
    const backstopActive = this.isBackstopActive(nowMs);
    const rawTarget = backstopActive ? Math.min(fr.scalar, this.backstopGain) : fr.scalar;

    const effLum = this.hasReadback
      ? Math.min(1, Math.max(this.renderedPreLum, clampedLum, 0.25))
      : 1;
    let maxRisePerMs = (GENERAL_DELTA * GAIN_RECOVERY_SAFETY) / (GAIN_RECOVERY_WINDOW_MS * effLum);
    const satRed = nowMs <= this.renderedRedUntilMs || red?.saturated === true;
    if (satRed) {
      const effRed = Math.min(
        1,
        Math.max(this.renderedPreRed, red?.saturated ? red.value : 0, 0.25),
      );
      maxRisePerMs = Math.min(
        maxRisePerMs,
        (RED_DELTA * GAIN_RECOVERY_SAFETY) / (GAIN_RECOVERY_WINDOW_MS * effRed),
      );
    }

    if (rawTarget <= this.blitGain) {
      this.blitGain = rawTarget;
    } else {
      this.blitGain = Math.min(rawTarget, this.blitGain + maxRisePerMs * dt);
    }
    this.blitGain = Math.min(1, Math.max(0, this.blitGain));
    this.gainHistory.push({ gain: this.blitGain, tMs: nowMs });
    if (this.gainHistory.length > GAIN_HISTORY_LIMIT) {
      this.gainHistory.shift();
    }

    return {
      audioScalar: fr.scalar,
      backstopActive,
      blitGain: this.blitGain,
      eased: fr.eased || backstopActive || this.blitGain < 0.9999,
      general: fr.general,
      red: fr.red,
    };
  }

  recordReadback(nowMs: number, sample: ReadbackRgbSample): ReadbackVerdict {
    const [mr, mg, mb] = sample.mean;
    let tripped = false;
    let maxGeneral = 0;
    let maxRed = 0;

    let maxDispLum = relativeLuminance(mr, mg, mb);
    let maxDispRed = isSaturatedRed(mr, mg, mb) ? redValue(mr, mg, mb) : 0;
    let anySatRed = isSaturatedRed(mr, mg, mb);

    const globalMeasurement = this.monitor.push(nowMs, mr, mg, mb);
    maxGeneral = Math.max(maxGeneral, globalMeasurement.general);
    maxRed = Math.max(maxRed, globalMeasurement.red);
    if (globalMeasurement.tripped) {
      tripped = true;
    }

    const count = Math.min(sample.quadrants.length, this.quadrantMonitors.length);
    for (let q = 0; q < count; q++) {
      const [qr, qg, qb] = sample.quadrants[q];
      const qLum = relativeLuminance(qr, qg, qb);
      if (qLum > maxDispLum) {
        maxDispLum = qLum;
      }
      if (isSaturatedRed(qr, qg, qb)) {
        anySatRed = true;
        const qRed = redValue(qr, qg, qb);
        if (qRed > maxDispRed) {
          maxDispRed = qRed;
        }
      }
      const qm = this.quadrantMonitors[q].push(nowMs, qr, qg, qb);
      maxGeneral = Math.max(maxGeneral, qm.general);
      maxRed = Math.max(maxRed, qm.red);
      if (qm.tripped) {
        tripped = true;
      }
    }

    const invGain = Math.max(0.05, this.estimateRenderedGain());
    const measuredPreLum = Math.min(1, maxDispLum / invGain);
    const measuredPreRed = Math.min(1, maxDispRed / invGain);
    const dtRb = this.lastReadbackMs === null ? 0 : Math.max(0, nowMs - this.lastReadbackMs);
    this.lastReadbackMs = nowMs;
    const decay = Math.exp(-dtRb / RENDERED_PEAK_DECAY_MS);
    this.renderedPreLum = this.hasReadback
      ? Math.max(measuredPreLum, this.renderedPreLum * decay)
      : measuredPreLum;
    this.renderedPreRed = this.hasReadback
      ? Math.max(measuredPreRed, this.renderedPreRed * decay)
      : measuredPreRed;
    if (anySatRed) {
      this.renderedRedUntilMs = Math.max(this.renderedRedUntilMs, nowMs + RENDERED_PEAK_DECAY_MS);
    }
    this.hasReadback = true;

    if (tripped) {
      this.backstopUntilMs = Math.max(this.backstopUntilMs, nowMs + this.cooldownMs);
    }
    return { maxGeneral, maxRed, tripped };
  }

  get outputTripCount(): number {
    let total = this.monitor.tripCount;
    for (const qm of this.quadrantMonitors) {
      total += qm.tripCount;
    }
    return total;
  }

  status(nowMs: number): {
    generalCount: number;
    redCount: number;
    eases: number;
    outputTrips: number;
    backstopActive: boolean;
  } {
    const ls = this.limiter.status(nowMs);
    return {
      backstopActive: this.isBackstopActive(nowMs),
      eases: ls.eases,
      generalCount: ls.generalCount,
      outputTrips: this.outputTripCount,
      redCount: ls.redCount,
    };
  }
}
