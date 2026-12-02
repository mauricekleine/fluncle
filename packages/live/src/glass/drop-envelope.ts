export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) {
    return x < edge0 ? 0 : 1;
  }
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export type DropShape = { riseMs: number; holdMs: number; fallMs: number };

export function dropPulse(nowMs: number, peakMs: number, shape: DropShape): number {
  const rise = smoothstep(peakMs - shape.riseMs, peakMs, nowMs);
  const fall = 1 - smoothstep(peakMs + shape.holdMs, peakMs + shape.holdMs + shape.fallMs, nowMs);
  return clamp01(rise * fall);
}

export const ARC_SPAN_MS = 28000;

export const ARC_CREST_FRACTION = 0.375;

export const CANONICAL_ARC_SHAPE: DropShape = { fallMs: 13000, holdMs: 1500, riseMs: 4000 };

export const REVEAL_SHAPE: DropShape = { fallMs: 8000, holdMs: 700, riseMs: 100 };

export const BUILD_RELEASE_MS = 140;

export const DROP_STATE_PRE_MS = 40;

export const DROP_STATE_POST_MS = 160;

function buildPulse(nowMs: number, startMs: number, peakMs: number, amplitude: number): number {
  if (nowMs <= startMs || nowMs >= peakMs + BUILD_RELEASE_MS) {
    return 0;
  }
  if (nowMs <= peakMs) {
    const t = clamp01((nowMs - startMs) / Math.max(1, peakMs - startMs));
    return clamp01(t * t * amplitude);
  }
  return clamp01((1 - smoothstep(peakMs, peakMs + BUILD_RELEASE_MS, nowMs)) * amplitude);
}

export class DropEnvelope {
  private arcOn = false;
  private hasArc = false;
  private arcStartMs = 0;
  private arcPeakMs = 0;
  private arcEndMs = 0;
  private arcShape: DropShape = CANONICAL_ARC_SHAPE;

  private revealOn = false;
  private revealStartMs: number | null = null;
  private revealPeakMs = 0;
  private revealEndMs = 0;
  private revealOpenStartMs: number | null = null;
  private revealOpenEndMs: number | null = null;

  triggerArc(nowMs: number, spanMs?: number, shape?: DropShape): void {
    const span = spanMs !== undefined && spanMs > 0 ? Math.min(spanMs, ARC_SPAN_MS) : ARC_SPAN_MS;
    const preserveReveal =
      !this.hasArc ||
      (this.revealStartMs !== null && this.revealStartMs >= nowMs) ||
      (this.revealOpenStartMs !== null && this.revealOpenStartMs >= nowMs);
    this.arcShape = shape ?? CANONICAL_ARC_SHAPE;
    this.arcStartMs = nowMs;
    this.arcPeakMs = nowMs + span * ARC_CREST_FRACTION;
    this.arcEndMs = this.arcPeakMs + this.arcShape.holdMs + this.arcShape.fallMs;
    this.arcOn = true;
    this.hasArc = true;
    if (!preserveReveal) {
      this.revealOn = false;
      this.revealStartMs = null;
      this.revealOpenStartMs = null;
      this.revealOpenEndMs = null;
    }
  }

  clearArc(): void {
    this.arcOn = false;
    this.hasArc = false;
  }

  reset(): void {
    this.arcOn = false;
    this.hasArc = false;
    this.revealOn = false;
    this.revealStartMs = null;
    this.revealOpenStartMs = null;
    this.revealOpenEndMs = null;
  }

  fireReveal(nowMs: number): void {
    this.revealStartMs = nowMs;
    this.revealPeakMs = nowMs + REVEAL_SHAPE.riseMs;
    this.revealEndMs = this.revealPeakMs + REVEAL_SHAPE.holdMs + REVEAL_SHAPE.fallMs;
    this.revealOn = true;
    if (this.revealOpenStartMs === null && !(this.hasArc && nowMs >= this.arcPeakMs)) {
      this.revealOpenStartMs = nowMs;
      this.revealOpenEndMs = this.revealPeakMs;
    }
  }

  get arcActive(): boolean {
    return this.arcOn;
  }
  get revealActive(): boolean {
    return this.revealOn;
  }

  value(nowMs: number, livingIdle: number): number {
    let v = clamp01(livingIdle);
    if (this.arcOn) {
      if (nowMs >= this.arcEndMs) {
        this.arcOn = false;
      } else {
        const a = dropPulse(nowMs, this.arcPeakMs, this.arcShape);
        if (a > v) {
          v = a;
        }
      }
    }
    if (this.revealOn) {
      if (nowMs >= this.revealEndMs) {
        this.revealOn = false;
      } else {
        const r = dropPulse(nowMs, this.revealPeakMs, REVEAL_SHAPE);
        if (r > v) {
          v = r;
        }
      }
    }
    return clamp01(v);
  }

  build(nowMs: number, flux: number): number {
    const amplitude = 0.72 + 0.28 * clamp01(flux);
    let v = 0;
    const revealedBefore = this.revealOpenEndMs !== null && nowMs > this.revealOpenEndMs;
    if (this.hasArc && !revealedBefore) {
      const leadMs = Math.min(this.arcShape.riseMs, Math.max(1, this.arcPeakMs - this.arcStartMs));
      const arcBuild = buildPulse(nowMs, this.arcPeakMs - leadMs, this.arcPeakMs, amplitude);
      if (arcBuild > v) {
        v = arcBuild;
      }
    }
    if (this.revealOpenStartMs !== null && this.revealOpenEndMs !== null) {
      const revealBuild = buildPulse(
        nowMs,
        this.revealOpenStartMs,
        this.revealOpenEndMs,
        amplitude,
      );
      if (revealBuild > v) {
        v = revealBuild;
      }
    }
    return clamp01(v);
  }

  dropState(nowMs: number, bass: number, energy: number): number {
    const arcOpen = this.hasArc
      ? smoothstep(this.arcPeakMs - DROP_STATE_PRE_MS, this.arcPeakMs + DROP_STATE_POST_MS, nowMs)
      : 0;
    const revealOpen =
      this.revealOpenStartMs !== null && this.revealOpenEndMs !== null
        ? smoothstep(this.revealOpenStartMs, this.revealOpenEndMs, nowMs)
        : 0;
    const open = Math.max(arcOpen, revealOpen);
    if (open <= 0) {
      return 0;
    }
    const body = clamp01(0.6 * clamp01(bass) + 0.4 * clamp01(energy));
    return clamp01(open * (0.72 + 0.28 * body));
  }
}

export type DropDetectorOptions = {
  dipLevel: number;

  surgeLevel: number;

  dipHoldMs: number;

  confirmMs: number;

  refractoryMs: number;

  armedExpiryMs?: number;

  bassDipLevel?: number;

  bassSurgeLevel?: number;

  fluxSurgeLevel?: number;
};

export type DropSignals = {
  bass?: number;
  flux?: number;
  muted?: boolean;
};

export const DEFAULT_DROP_DETECTOR: Required<DropDetectorOptions> = {
  armedExpiryMs: 20_000,
  bassDipLevel: 0.24,
  bassSurgeLevel: 0.48,
  confirmMs: 90,
  dipHoldMs: 1200,
  dipLevel: 0.28,
  fluxSurgeLevel: 0.14,
  refractoryMs: 8000,
  surgeLevel: 0.55,
};

export class DropDetector {
  private readonly opts: Required<DropDetectorOptions>;
  private dipStartMs: number | null = null;
  private armed = false;
  private armedAtMs: number | null = null;
  private surgeStartMs: number | null = null;
  private surgePeakFlux = 0;
  private lastFireMs = Number.NEGATIVE_INFINITY;

  constructor(opts: DropDetectorOptions = DEFAULT_DROP_DETECTOR) {
    this.opts = { ...DEFAULT_DROP_DETECTOR, ...opts };
  }

  reset(): void {
    this.dipStartMs = null;
    this.armed = false;
    this.armedAtMs = null;
    this.surgeStartMs = null;
    this.surgePeakFlux = 0;
    this.lastFireMs = Number.NEGATIVE_INFINITY;
  }

  get isArmed(): boolean {
    return this.armed;
  }

  observe(nowMs: number, energy: number, signals?: DropSignals): boolean {
    const o = this.opts;
    if (signals?.muted) {
      this.dipStartMs = null;
      this.surgeStartMs = null;
      this.surgePeakFlux = 0;
      return false;
    }

    const hasBass = signals?.bass !== undefined;
    const bass = signals?.bass ?? energy;
    const isDip = hasBass ? energy < o.dipLevel || bass < o.bassDipLevel : energy < o.dipLevel;

    if (isDip) {
      if (this.dipStartMs === null) {
        this.dipStartMs = nowMs;
      }
      if (nowMs - this.dipStartMs >= o.dipHoldMs) {
        this.armed = true;
        this.armedAtMs = nowMs;
      }
      this.surgeStartMs = null;
      this.surgePeakFlux = 0;
      return false;
    }

    this.dipStartMs = null;
    if (this.armed && this.armedAtMs !== null && nowMs - this.armedAtMs > o.armedExpiryMs) {
      this.armed = false;
      this.armedAtMs = null;
      this.surgeStartMs = null;
      this.surgePeakFlux = 0;
      return false;
    }

    const bassReady = hasBass ? bass >= o.bassSurgeLevel : true;
    const energyReady = energy >= o.surgeLevel;
    if (this.armed && energyReady && bassReady) {
      if (this.surgeStartMs === null) {
        this.surgeStartMs = nowMs;
        this.surgePeakFlux = signals?.flux ?? 0;
      } else if (signals?.flux !== undefined && signals.flux > this.surgePeakFlux) {
        this.surgePeakFlux = signals.flux;
      }

      const fluxReady =
        signals?.flux === undefined ||
        this.surgePeakFlux >= o.fluxSurgeLevel ||
        bass >= o.bassSurgeLevel + 0.14;

      if (
        fluxReady &&
        nowMs - this.surgeStartMs >= o.confirmMs &&
        nowMs - this.lastFireMs >= o.refractoryMs
      ) {
        this.lastFireMs = nowMs;
        this.armed = false;
        this.armedAtMs = null;
        this.surgeStartMs = null;
        this.surgePeakFlux = 0;
        return true;
      }
    } else {
      this.surgeStartMs = null;
      this.surgePeakFlux = 0;
    }
    return false;
  }
}
