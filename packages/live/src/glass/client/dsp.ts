import { MEL_LOG_GAIN } from "../../bridge/mel.ts";

export const MIC_CONSTRAINTS: MediaTrackConstraints & { latency?: number } = {
  autoGainControl: false,
  echoCancellation: false,
  latency: 0.01,
  noiseSuppression: false,
  sampleRate: 48000,
};

export type DspFrame = {
  sub: number;
  bass: number;
  mid: number;
  treble: number;
  air: number;
  energy: number;
  swell: number;
  kick: number;
  kickHit: number;
  snareHit: number;
  flux: number;
  onsetPulse: number;
  beatPulse: number;
  downbeatPulse: number;
  audioHit: number;
  build: number;
  dropState: number;
  rms: number;

  bassFast: number;
  midFast: number;
  trebleFast: number;
  energyFast: number;

  drop: number;
};

export type SevenBands = {
  sub: number;
  kick: number;
  bass: number;
  mid: number;
  snare: number;
  treble: number;
  air: number;
};

const MEL_BINS = 40;
const MEL_MAX_HZ = 8000;

const FAST_FFT_SIZE = 2048;
const SLOW_FFT_SIZE = 4096;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const alphaFor = (dtSec: number, tauSec: number): number =>
  tauSec <= 0 ? 1 : 1 - Math.exp(-dtSec / tauSec);

const emaDt = (
  state: number,
  value: number,
  dtSec: number,
  attackSec: number,
  releaseSec: number,
): number => {
  const tau = value > state ? attackSec : releaseSec;
  return state + (value - state) * alphaFor(dtSec, tau);
};

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}
function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

export function binHz(index: number, sampleRate: number, fftSize: number): number {
  return (index * sampleRate) / fftSize;
}

export function bandEnergies7(bins: Float32Array, sampleRate: number, fftSize: number): SevenBands {
  let subSq = 0;
  let kickSq = 0;
  let bassSq = 0;
  let midSq = 0;
  let snareBodySq = 0;
  let snareSnapSq = 0;
  let trebleSq = 0;
  let airSq = 0;

  for (let i = 1; i < bins.length; i++) {
    const f = binHz(i, sampleRate, fftSize);
    if (f >= 16000) {
      break;
    }
    const db = bins[i];
    if (!Number.isFinite(db) || db <= -140) {
      continue;
    }
    const mag = Math.pow(10, db / 20);
    const p = mag * mag;
    if (f >= 25 && f < 65) {
      subSq += p;
    }
    if (f >= 65 && f < 150) {
      kickSq += p;
    }
    if (f >= 25 && f < 150) {
      bassSq += p;
    }
    if (f >= 150 && f < 2000) {
      midSq += p;
    }
    if (f >= 170 && f < 280) {
      snareBodySq += p;
    }
    if (f >= 1800 && f < 5000) {
      snareSnapSq += p;
    }
    if (f >= 2000 && f < 16000) {
      trebleSq += p;
    }
    if (f >= 8000 && f < 16000) {
      airSq += p;
    }
  }

  return {
    air: Math.sqrt(airSq),
    bass: Math.sqrt(bassSq),
    kick: Math.sqrt(kickSq),
    mid: Math.sqrt(midSq),
    snare: Math.sqrt(snareBodySq) * 0.4 + Math.sqrt(snareSnapSq) * 0.6,
    sub: Math.sqrt(subSq),
    treble: Math.sqrt(trebleSq),
  };
}

export function spectralRms(bins: Float32Array): number {
  let powerSum = 0;
  for (let i = 1; i < bins.length; i++) {
    const db = bins[i];
    if (!Number.isFinite(db) || db <= -140) {
      continue;
    }
    const mag = Math.pow(10, db / 20);
    powerSum += mag * mag;
  }
  return clamp01(Math.sqrt(powerSum) * 2.5);
}

export function bandEnergies(
  bins: Float32Array,
  sampleRate: number,
  fftSize: number,
): { bass: number; mid: number; treble: number } {
  const b = bandEnergies7(bins, sampleRate, fftSize);
  return { bass: b.bass, mid: b.mid, treble: b.treble };
}

export type MelFilter = { lo: number; hi: number; peak: number };

export function buildMelFilters(): MelFilter[] {
  const melLo = hzToMel(0);
  const melHi = hzToMel(MEL_MAX_HZ);
  const points: number[] = [];
  for (let i = 0; i < MEL_BINS + 2; i++) {
    points.push(melToHz(melLo + ((melHi - melLo) * i) / (MEL_BINS + 1)));
  }
  const filters: MelFilter[] = [];
  for (let m = 1; m <= MEL_BINS; m++) {
    filters.push({ hi: points[m + 1], lo: points[m - 1], peak: points[m] });
  }
  return filters;
}

export function computeMelFrame(
  bins: Float32Array,
  sampleRate: number,
  fftSize: number,
  filters: MelFilter[],
): number[] {
  const out: number[] = Array.from({ length: filters.length }, () => 0);
  for (let m = 0; m < filters.length; m++) {
    const f = filters[m];
    let acc = 0;
    let wSum = 0;
    for (let i = 1; i < bins.length; i++) {
      const hz = binHz(i, sampleRate, fftSize);
      if (hz < f.lo || hz > f.hi) {
        continue;
      }
      const mag = Math.pow(10, bins[i] / 20);
      const w = Math.max(
        0,
        hz <= f.peak
          ? (hz - f.lo) / Math.max(f.peak - f.lo, 1e-6)
          : (f.hi - hz) / Math.max(f.hi - f.peak, 1e-6),
      );
      acc += mag * w;
      wSum += w;
    }
    const avg = wSum > 0 ? acc / wSum : 0;
    out[m] = Math.log1p(avg * MEL_LOG_GAIN);
  }
  return out;
}

export class BeatClock {
  private bpm = 174;
  private phase = 0;
  private beatIndex = 0;
  private lastLockMs = Number.NEGATIVE_INFINITY;
  private pulse = 0;
  private downbeat = 0;

  setBpm(bpm: number | null | undefined): void {
    if (typeof bpm === "number" && Number.isFinite(bpm) && bpm >= 60 && bpm <= 220) {
      this.bpm = bpm;
    }
  }

  get currentBpm(): number {
    return this.bpm;
  }

  reset(): void {
    this.phase = 0;
    this.beatIndex = 0;
    this.lastLockMs = Number.NEGATIVE_INFINITY;
    this.pulse = 0;
    this.downbeat = 0;
  }

  step(
    nowMs: number,
    dtSec: number,
    onset: number,
    energy: number,
  ): { beatPulse: number; downbeatPulse: number } {
    if (energy < 0.02) {
      const decay = Math.exp(-dtSec / 0.12);
      this.pulse *= decay;
      this.downbeat *= decay;
      return { beatPulse: clamp01(this.pulse), downbeatPulse: clamp01(this.downbeat) };
    }

    const beatSec = 60 / this.bpm;
    const firstTick =
      this.lastLockMs === Number.NEGATIVE_INFINITY && this.phase === 0 && this.pulse === 0;
    this.phase += dtSec / beatSec;
    let wrapped = firstTick;
    while (this.phase >= 1) {
      this.phase -= 1;
      this.beatIndex = (this.beatIndex + 1) % 4;
      wrapped = true;
    }

    const minLockGapMs = beatSec * 650;
    if (onset > 0.35 && nowMs - this.lastLockMs >= minLockGapMs) {
      const err = this.phase > 0.5 ? this.phase - 1 : this.phase;
      this.phase = (this.phase - err * 0.18 + 1) % 1;
      this.lastLockMs = nowMs;
    }

    const targetBeat = wrapped ? 1 : Math.exp(-this.phase * 4.5);
    const targetDownbeat = this.beatIndex === 0 ? targetBeat : 0;
    this.pulse = Math.max(targetBeat, this.pulse * Math.exp(-dtSec / 0.09));
    this.downbeat = Math.max(targetDownbeat, this.downbeat * Math.exp(-dtSec / 0.12));

    return { beatPulse: clamp01(this.pulse), downbeatPulse: clamp01(this.downbeat) };
  }
}

export class DspProcessor {
  lowLatency = true;

  private lastMs: number | null = null;
  private prevLogFast: Float32Array | null = null;
  private prevLogSlow: Float32Array | null = null;

  private peakSub = 1e-4;
  private peakKick = 1e-4;
  private peakBass = 1e-4;
  private peakMid = 1e-4;
  private peakSnare = 1e-4;
  private peakTreble = 1e-4;
  private peakAir = 1e-4;
  private peakFlux = 1e-3;

  private peakFastBass = 1e-4;
  private peakFastKick = 1e-4;
  private peakFastMid = 1e-4;
  private peakFastSnare = 1e-4;
  private peakFastTreble = 1e-4;
  private peakFastFlux = 1e-3;

  private sSub = 0;
  private sBass = 0;
  private sMid = 0;
  private sTreble = 0;
  private sAir = 0;
  private sEnergy = 0;
  private swell = 0;
  private kickSlow = 0;
  private snareSlow = 0;
  private fluxSlow = 0;
  private prevKickSlow = 0;
  private prevSnareSlow = 0;
  private dropEnv = 0;
  private buildEnv = 0;
  private dropStateEnv = 0;

  private sBassFast = 0;
  private sMidFast = 0;
  private sTrebleFast = 0;
  private sEnergyFast = 0;
  private kickFast = 0;
  private snareFast = 0;
  private fluxFast = 0;
  private onsetEnv = 0;
  private prevKickFast = 0;
  private prevSnareFast = 0;

  private readonly beatClock = new BeatClock();

  setBpm(bpm: number | null | undefined): void {
    this.beatClock.setBpm(bpm);
  }

  private computeFlux(
    bins: Float32Array,
    prev: Float32Array | null,
  ): { flux: number; next: Float32Array } {
    const n = bins.length;
    const next = prev && prev.length === n ? prev : new Float32Array(n);
    const initialized = prev !== null && prev.length === n;
    let sum = 0;
    let count = 0;
    for (let i = 1; i < n; i++) {
      const db = bins[i];
      const mag = Number.isFinite(db) && db > -140 ? Math.pow(10, db / 20) : 0;
      const logMag = Math.log1p(mag * 100);
      if (initialized) {
        const diff = logMag - next[i];
        if (diff > 0) {
          sum += diff;
        }
        count++;
      }
      next[i] = logMag;
    }
    return { flux: count > 0 ? sum / count : 0, next };
  }

  update(
    slowBins: Float32Array,
    fastBins: Float32Array,
    sampleRate: number,
    nowMs: number,
    slowFftSize = SLOW_FFT_SIZE,
    fastFftSize = FAST_FFT_SIZE,
  ): DspFrame {
    const dtSec =
      this.lastMs === null
        ? 1 / 60
        : Math.min(0.1, Math.max(1 / 240, (nowMs - this.lastMs) / 1000));
    this.lastMs = nowMs;

    const peakDecay = Math.exp(-dtSec / 22);
    const fluxPeakDecay = Math.exp(-dtSec / 14);
    const floor = 1e-4;

    const rawRms = spectralRms(slowBins);
    const slow = bandEnergies7(slowBins, sampleRate, slowFftSize);
    const slowFluxRes = this.computeFlux(slowBins, this.prevLogSlow);
    this.prevLogSlow = slowFluxRes.next;

    this.peakSub = Math.max(slow.sub, this.peakSub * peakDecay, floor);
    this.peakKick = Math.max(slow.kick, this.peakKick * peakDecay, floor);
    this.peakBass = Math.max(slow.bass, this.peakBass * peakDecay, floor);
    this.peakMid = Math.max(slow.mid, this.peakMid * peakDecay, floor);
    this.peakSnare = Math.max(slow.snare, this.peakSnare * peakDecay, floor);
    this.peakTreble = Math.max(slow.treble, this.peakTreble * peakDecay, floor);
    this.peakAir = Math.max(slow.air, this.peakAir * peakDecay, floor);
    this.peakFlux = Math.max(slowFluxRes.flux, this.peakFlux * fluxPeakDecay, 1e-3);

    const nSub = clamp01(slow.sub / this.peakSub);
    const nKick = clamp01(slow.kick / this.peakKick);
    const nBass = clamp01(slow.bass / this.peakBass);
    const nMid = clamp01(slow.mid / this.peakMid);
    const nSnare = clamp01(slow.snare / this.peakSnare);
    const nTreble = clamp01(slow.treble / this.peakTreble);
    const nAir = clamp01(slow.air / this.peakAir);
    const nFluxSlow = clamp01(slowFluxRes.flux / this.peakFlux);

    this.sSub = emaDt(this.sSub, nSub, dtSec, 0.025, 0.18);
    this.sBass = emaDt(this.sBass, nBass, dtSec, 0.02, 0.15);
    this.sMid = emaDt(this.sMid, nMid, dtSec, 0.022, 0.16);
    this.sTreble = emaDt(this.sTreble, nTreble, dtSec, 0.018, 0.13);
    this.sAir = emaDt(this.sAir, nAir, dtSec, 0.018, 0.13);
    const rawEnergy = nBass * 0.45 + nMid * 0.35 + nTreble * 0.2;
    this.sEnergy = emaDt(this.sEnergy, rawEnergy, dtSec, 0.03, 0.22);

    const swellTarget = clamp01(0.6 * this.sBass + 0.4 * this.sEnergy);
    this.swell = emaDt(this.swell, swellTarget, dtSec, 0.8, 1.6);

    const kickDeltaSlow = Math.max(0, nKick - this.prevKickSlow);
    this.prevKickSlow = nKick;
    const kickDecay = Math.exp(-dtSec / 0.11);
    this.kickSlow = Math.max(this.kickSlow * kickDecay, clamp01(kickDeltaSlow * 3.8));

    const snareDeltaSlow = Math.max(0, nSnare - this.prevSnareSlow);
    this.prevSnareSlow = nSnare;
    const snareDecay = Math.exp(-dtSec / 0.09);
    const snareWeightSlow = Math.max(0, nSnare - nSub * 0.25);
    this.snareSlow = Math.max(
      this.snareSlow * snareDecay,
      clamp01(snareDeltaSlow * 3.6 + snareWeightSlow * 0.35 * (snareDeltaSlow > 0.04 ? 1 : 0)),
    );

    const fluxDecay = Math.exp(-dtSec / 0.075);
    this.fluxSlow = Math.max(this.fluxSlow * fluxDecay, nFluxSlow);

    const lo = this.swell * 0.9;
    const hi = this.swell * 1.4 + 0.05;
    const x = clamp01((this.sEnergy - lo) / Math.max(hi - lo, 1e-4));
    const dropTarget = x * x * (3 - 2 * x);
    this.dropEnv = emaDt(this.dropEnv, dropTarget, dtSec, 0.12, 0.28);

    const fast = bandEnergies7(fastBins, sampleRate, fastFftSize);
    const fastFluxRes = this.computeFlux(fastBins, this.prevLogFast);
    this.prevLogFast = fastFluxRes.next;

    this.peakFastBass = Math.max(fast.bass, this.peakFastBass * peakDecay, floor);
    this.peakFastKick = Math.max(fast.kick, this.peakFastKick * peakDecay, floor);
    this.peakFastMid = Math.max(fast.mid, this.peakFastMid * peakDecay, floor);
    this.peakFastSnare = Math.max(fast.snare, this.peakFastSnare * peakDecay, floor);
    this.peakFastTreble = Math.max(fast.treble, this.peakFastTreble * peakDecay, floor);
    this.peakFastFlux = Math.max(fastFluxRes.flux, this.peakFastFlux * fluxPeakDecay, 1e-3);

    const nbF = clamp01(fast.bass / this.peakFastBass);
    const nkF = clamp01(fast.kick / this.peakFastKick);
    const nmF = clamp01(fast.mid / this.peakFastMid);
    const nsF = clamp01(fast.snare / this.peakFastSnare);
    const ntF = clamp01(fast.treble / this.peakFastTreble);
    const nfF = clamp01(fastFluxRes.flux / this.peakFastFlux);

    this.sBassFast = emaDt(this.sBassFast, nbF, dtSec, 0.008, 0.045);
    this.sMidFast = emaDt(this.sMidFast, nmF, dtSec, 0.01, 0.05);
    this.sTrebleFast = emaDt(this.sTrebleFast, ntF, dtSec, 0.008, 0.045);
    this.sEnergyFast = emaDt(
      this.sEnergyFast,
      nbF * 0.45 + nmF * 0.35 + ntF * 0.2,
      dtSec,
      0.012,
      0.06,
    );

    const kickDeltaFast = Math.max(0, nkF - this.prevKickFast);
    this.prevKickFast = nkF;
    this.kickFast = Math.max(this.kickFast * kickDecay, clamp01(kickDeltaFast * 3.8));

    const snareDeltaFast = Math.max(0, nsF - this.prevSnareFast);
    this.prevSnareFast = nsF;
    this.snareFast = Math.max(this.snareFast * snareDecay, clamp01(snareDeltaFast * 3.8));

    this.fluxFast = Math.max(this.fluxFast * fluxDecay, nfF);

    const low = this.lowLatency;
    const kickHit = low ? this.kickFast : this.kickSlow;
    const snareHit = low ? this.snareFast : this.snareSlow;
    const flux = low ? this.fluxFast : this.fluxSlow;

    const rawOnset = clamp01(Math.max(flux, kickHit * 0.9, snareHit * 0.9));
    this.onsetEnv = Math.max(this.onsetEnv * Math.exp(-dtSec / 0.065), rawOnset);

    const clock = this.beatClock.step(nowMs, dtSec, Math.max(kickHit, flux * 0.8), this.sEnergy);
    const audioHit = clamp01(Math.max(kickHit, snareHit * 0.85, this.onsetEnv * 0.75));

    const buildTarget = clamp01(
      (this.sMid * 0.5 + this.sTreble * 0.3 + flux * 0.2) * (1 - this.sBass * 0.65),
    );
    this.buildEnv = emaDt(this.buildEnv, buildTarget, dtSec, 0.25, 0.6);

    const dropStateTarget = clamp01(this.sBass * 0.65 + this.sEnergy * 0.35);
    this.dropStateEnv = emaDt(this.dropStateEnv, dropStateTarget, dtSec, 0.15, 0.9);

    return {
      air: clamp01(this.sAir),
      audioHit,
      bass: clamp01(this.sBass),
      bassFast: clamp01(low ? this.sBassFast : this.sBass),
      beatPulse: clock.beatPulse,
      build: clamp01(this.buildEnv),
      downbeatPulse: clock.downbeatPulse,
      drop: clamp01(this.dropEnv),
      dropState: clamp01(this.dropStateEnv),
      energy: clamp01(this.sEnergy),
      energyFast: clamp01(low ? this.sEnergyFast : this.sEnergy),
      flux: clamp01(flux),
      kick: clamp01(kickHit),
      kickHit: clamp01(kickHit),
      mid: clamp01(this.sMid),
      midFast: clamp01(low ? this.sMidFast : this.sMid),
      onsetPulse: clamp01(this.onsetEnv),
      rms: rawRms,
      snareHit: clamp01(snareHit),
      sub: clamp01(this.sSub),
      swell: clamp01(this.swell),
      treble: clamp01(this.sTreble),
      trebleFast: clamp01(low ? this.sTrebleFast : this.sTreble),
    };
  }
}

export class Dsp {
  readonly ctx: AudioContext;
  readonly analyser: AnalyserNode;
  readonly fastAnalyser: AnalyserNode;

  private sink: GainNode;
  private bins: Float32Array<ArrayBuffer>;
  private fastBins: Float32Array<ArrayBuffer>;
  private source: MediaStreamAudioSourceNode | null = null;
  private liveConnected = false;
  private readonly processor = new DspProcessor();
  private melFilters: MelFilter[] = buildMelFilters();

  constructor() {
    const Ctor: typeof AudioContext =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctor({ latencyHint: "interactive", sampleRate: 48000 });
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = SLOW_FFT_SIZE;
    this.analyser.smoothingTimeConstant = 0;
    this.fastAnalyser = this.ctx.createAnalyser();
    this.fastAnalyser.fftSize = FAST_FFT_SIZE;
    this.fastAnalyser.smoothingTimeConstant = 0;
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0;

    this.analyser.connect(this.sink);
    this.fastAnalyser.connect(this.sink);
    this.sink.connect(this.ctx.destination);
    this.bins = new Float32Array(this.analyser.frequencyBinCount);
    this.fastBins = new Float32Array(this.fastAnalyser.frequencyBinCount);
  }

  get lowLatency(): boolean {
    return this.processor.lowLatency;
  }

  set lowLatency(value: boolean) {
    this.processor.lowLatency = value;
  }

  get hasLiveAudio(): boolean {
    return this.liveConnected;
  }

  markLiveAudio(): void {
    this.liveConnected = true;
  }

  setBpm(bpm: number | null | undefined): void {
    this.processor.setBpm(bpm);
  }

  connect(stream: MediaStream): void {
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {}
    }
    this.source = this.ctx.createMediaStreamSource(stream);
    this.source.connect(this.analyser);
    this.source.connect(this.fastAnalyser);
    this.liveConnected = true;
  }

  get analyserNode(): AnalyserNode {
    return this.analyser;
  }

  get fastAnalyserNode(): AnalyserNode {
    return this.fastAnalyser;
  }

  update(nowMs = performance.now()): DspFrame {
    this.analyser.getFloatFrequencyData(this.bins);
    this.fastAnalyser.getFloatFrequencyData(this.fastBins);
    return this.processor.update(
      this.bins,
      this.fastBins,
      this.ctx.sampleRate,
      nowMs,
      SLOW_FFT_SIZE,
      FAST_FFT_SIZE,
    );
  }

  melFrame(): number[] {
    return computeMelFrame(this.bins, this.ctx.sampleRate, SLOW_FFT_SIZE, this.melFilters);
  }
}
