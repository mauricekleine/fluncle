import { DEFAULT_DOWNBEAT_DECAY } from "./audio-signals";
import { type BeatState, type UseBeatOptions, useBeat } from "./use-beat";

export const useDownbeat = (downbeats: number[], options: UseBeatOptions = {}): BeatState =>
  useBeat(downbeats, {
    bpm: options.bpm,
    decay: options.decay ?? DEFAULT_DOWNBEAT_DECAY,
  });
