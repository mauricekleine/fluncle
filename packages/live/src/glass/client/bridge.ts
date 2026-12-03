import { BRIDGE_PORT, BRIDGE_WS_PATH } from "../../contract.ts";
import { type ShowCommand, type ShowState } from "../../contract.ts";

export type BridgeStatus = "off" | "connecting" | "live";

export type LocalDisplayControls = {
  awaitingSync?: boolean;
  blackout: boolean;
  intensity: number;
  lastBlackoutRev?: number;
  lastInstanceId?: string;
  lastIntensityRev?: number;
  lastOperatorRev?: number;
  localBlackoutLatch?: boolean;
};

export function createLocalDisplayControls(
  init: Partial<LocalDisplayControls> = {},
): LocalDisplayControls {
  return {
    awaitingSync: init.awaitingSync ?? false,
    blackout: init.blackout ?? false,
    intensity: init.intensity ?? 1,
    lastBlackoutRev: init.lastBlackoutRev ?? 0,
    lastInstanceId: init.lastInstanceId,
    lastIntensityRev: init.lastIntensityRev ?? 0,
    lastOperatorRev: init.lastOperatorRev ?? 0,
    localBlackoutLatch: init.localBlackoutLatch ?? false,
  };
}

export function markBridgeDisconnected(current: LocalDisplayControls): LocalDisplayControls {
  return {
    ...current,
    awaitingSync: true,
  };
}

export function setLocalBlackout(current: LocalDisplayControls, on: boolean): LocalDisplayControls {
  return {
    ...current,
    blackout: on,
    localBlackoutLatch: on,
  };
}

export function setLocalIntensity(
  current: LocalDisplayControls,
  value: number,
): LocalDisplayControls {
  return {
    ...current,
    intensity: Math.min(1.6, Math.max(0.4, value)),
  };
}

function nextClampedIntensity(currentIntensity: number, snapshotIntensity: number): number | null {
  if (!Number.isFinite(snapshotIntensity)) {
    return null;
  }
  const next = Math.min(1.6, Math.max(0.4, snapshotIntensity));
  return Math.abs(currentIntensity - next) > 1e-3 ? next : null;
}

function applySyncSnapshot(params: {
  blackout: boolean;
  blackoutRev: number;
  intensity: number;
  intensityRev: number;
  localBlackoutLatch: boolean;
  prevBlackoutRev: number;
  prevIntensityRev: number;
  snapshot: ShowState;
}) {
  let { blackout, intensity } = params;
  let nextLatch = params.localBlackoutLatch;
  let changed = false;

  if (params.snapshot.blackout && !blackout) {
    blackout = true;
    nextLatch = false;
    changed = true;
  } else if (params.snapshot.blackout && blackout) {
    nextLatch = false;
  } else if (
    !params.localBlackoutLatch &&
    blackout &&
    params.blackoutRev > params.prevBlackoutRev
  ) {
    blackout = false;
    changed = true;
  }

  if (params.intensityRev > 0 && params.intensityRev !== params.prevIntensityRev) {
    const updated = nextClampedIntensity(intensity, params.snapshot.intensity);
    if (updated !== null) {
      intensity = updated;
      changed = true;
    }
  }

  return {
    blackout,
    changed,
    intensity,
    lastBlackoutRev: params.blackoutRev,
    lastIntensityRev: params.intensityRev,
    nextLatch,
  };
}

function applyLiveSnapshot(params: {
  blackout: boolean;
  blackoutRev: number;
  intensity: number;
  intensityRev: number;
  localBlackoutLatch: boolean;
  prevBlackoutRev: number;
  prevIntensityRev: number;
  snapshot: ShowState;
}) {
  let { blackout, intensity } = params;
  let nextLatch = params.localBlackoutLatch;
  let lastBlackoutRev = params.prevBlackoutRev;
  let lastIntensityRev = params.prevIntensityRev;
  let changed = false;

  if (params.blackoutRev > params.prevBlackoutRev) {
    lastBlackoutRev = params.blackoutRev;
    if (blackout !== params.snapshot.blackout) {
      blackout = params.snapshot.blackout;
      changed = true;
    }
    nextLatch = false;
  }

  if (params.intensityRev > params.prevIntensityRev) {
    lastIntensityRev = params.intensityRev;
    const updated = nextClampedIntensity(intensity, params.snapshot.intensity);
    if (updated !== null) {
      intensity = updated;
      changed = true;
    }
  }

  return { blackout, changed, intensity, lastBlackoutRev, lastIntensityRev, nextLatch };
}

export function applyOperatorSnapshot(
  current: LocalDisplayControls,
  snapshot: ShowState,
): { next: LocalDisplayControls; changed: boolean } {
  const control = snapshot.operatorControl;
  if (control?.authorized !== true) {
    return { changed: false, next: current };
  }
  const blackoutRev = Number.isFinite(control.blackoutRev) ? control.blackoutRev : 0;
  const intensityRev = Number.isFinite(control.intensityRev) ? control.intensityRev : 0;
  const rev = Number.isFinite(control.rev) ? control.rev : blackoutRev + intensityRev;
  const instanceId =
    typeof control.instanceId === "string" && control.instanceId.length > 0
      ? control.instanceId
      : undefined;
  const prevInstanceId = current.lastInstanceId;
  const instanceChanged =
    instanceId !== undefined && prevInstanceId !== undefined && instanceId !== prevInstanceId;

  const awaitingSync = current.awaitingSync === true || instanceChanged;
  const prevBlackoutRev = instanceChanged
    ? 0
    : (current.lastBlackoutRev ?? current.lastOperatorRev ?? 0);
  const prevIntensityRev = instanceChanged
    ? 0
    : (current.lastIntensityRev ?? current.lastOperatorRev ?? 0);
  const localBlackoutLatch = current.localBlackoutLatch ?? current.blackout;

  const params = {
    blackout: current.blackout,
    blackoutRev,
    intensity: current.intensity,
    intensityRev,
    localBlackoutLatch,
    prevBlackoutRev,
    prevIntensityRev,
    snapshot,
  };
  const outcome = awaitingSync ? applySyncSnapshot(params) : applyLiveSnapshot(params);

  return {
    changed: outcome.changed,
    next: {
      awaitingSync: false,
      blackout: outcome.blackout,
      intensity: outcome.intensity,
      lastBlackoutRev: outcome.lastBlackoutRev,
      lastInstanceId: instanceId ?? prevInstanceId,
      lastIntensityRev: outcome.lastIntensityRev,
      lastOperatorRev: rev,
      localBlackoutLatch: outcome.nextLatch,
    },
  };
}

type MelCommand = { cmd: "mel"; t: number; frame: number[]; rms?: number };
type OutboundCommand = ShowCommand | MelCommand;

export class BridgeClient {
  private ws: WebSocket | null = null;
  private url: string;
  private reconnectMs = 1000;
  private closed = false;
  private lastMelMs = 0;
  private lastHeartbeatMs = 0;

  status: BridgeStatus = "off";
  onState: ((s: ShowState) => void) | null = null;
  onStatus: ((s: BridgeStatus) => void) | null = null;

  constructor(host = "localhost", port: number = BRIDGE_PORT, token?: string | null) {
    const trimmed = token?.trim();
    const query = trimmed && trimmed.length > 0 ? `?token=${encodeURIComponent(trimmed)}` : "";
    this.url = `ws://${host}:${port}${BRIDGE_WS_PATH}${query}`;
  }

  private setStatus(s: BridgeStatus): void {
    if (this.status !== s) {
      this.status = s;
      this.onStatus?.(s);
    }
  }

  connect(): void {
    if (this.closed) {
      return;
    }
    this.setStatus("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.reconnectMs = 1000;
      this.setStatus("live");
    };
    ws.onmessage = (ev) => {
      try {
        const s = JSON.parse(String(ev.data)) as ShowState;
        this.onState?.(s);
      } catch {}
    };
    ws.onclose = () => {
      this.ws = null;
      this.setStatus("off");
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
    };
  }

  private scheduleReconnect(): void {
    if (this.closed) {
      return;
    }
    setTimeout(() => this.connect(), this.reconnectMs);
    this.reconnectMs = Math.min(this.reconnectMs * 1.6, 8000);
  }

  private sendRaw(cmd: OutboundCommand): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(cmd));
    }
  }

  send(cmd: ShowCommand): void {
    this.sendRaw(cmd);
  }

  heartbeat(nowMs: number, renderFrame: number): void {
    if (nowMs - this.lastHeartbeatMs >= 1000) {
      this.lastHeartbeatMs = nowMs;
      this.sendRaw({ cmd: "heartbeat", renderFrame });
    }
  }

  mel(nowMs: number, frame: number[], rms?: number): void {
    if (this.lastMelMs === 0) {
      this.lastMelMs = nowMs;
      this.sendRaw({ cmd: "mel", frame, rms, t: nowMs });
      return;
    }
    if (nowMs - this.lastMelMs >= 100) {
      const next = this.lastMelMs + 100;
      this.lastMelMs = nowMs - next > 300 ? nowMs : next;
      this.sendRaw({ cmd: "mel", frame, rms, t: nowMs });
    }
  }

  close(): void {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {}
  }
}
