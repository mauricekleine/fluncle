import { BRIDGE_PORT, BRIDGE_WS_PATH } from "../../contract.ts";
import { type ShowCommand, type ShowState } from "../../contract.ts";

export type BridgeStatus = "off" | "connecting" | "live";

export type LocalDisplayControls = {
  awaitingSync?: boolean;
  blackout: boolean;
  intensity: number;
  lastBlackoutRev?: number;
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

  const awaitingSync = current.awaitingSync === true;
  const prevBlackoutRev = current.lastBlackoutRev ?? current.lastOperatorRev ?? 0;
  const prevIntensityRev = current.lastIntensityRev ?? current.lastOperatorRev ?? 0;
  const localBlackoutLatch = current.localBlackoutLatch ?? current.blackout;

  let blackout = current.blackout;
  let nextLatch = localBlackoutLatch;
  let intensity = current.intensity;
  let lastBlackoutRev = prevBlackoutRev;
  let lastIntensityRev = prevIntensityRev;
  let changed = false;

  if (awaitingSync) {
    lastBlackoutRev = blackoutRev;
    lastIntensityRev = intensityRev;
    if (snapshot.blackout && !blackout) {
      blackout = true;
      nextLatch = false;
      changed = true;
    } else if (snapshot.blackout && blackout) {
      nextLatch = false;
    } else if (!localBlackoutLatch && blackout && blackoutRev > prevBlackoutRev) {
      blackout = false;
      changed = true;
    }
    if (
      intensityRev > 0 &&
      intensityRev !== prevIntensityRev &&
      Number.isFinite(snapshot.intensity)
    ) {
      const nextIntensity = Math.min(1.6, Math.max(0.4, snapshot.intensity));
      if (Math.abs(intensity - nextIntensity) > 1e-3) {
        intensity = nextIntensity;
        changed = true;
      }
    }
  } else {
    if (blackoutRev > prevBlackoutRev) {
      lastBlackoutRev = blackoutRev;
      if (blackout !== snapshot.blackout) {
        blackout = snapshot.blackout;
        changed = true;
      }
      nextLatch = false;
    }
    if (intensityRev > prevIntensityRev) {
      lastIntensityRev = intensityRev;
      if (Number.isFinite(snapshot.intensity)) {
        const nextIntensity = Math.min(1.6, Math.max(0.4, snapshot.intensity));
        if (Math.abs(intensity - nextIntensity) > 1e-3) {
          intensity = nextIntensity;
          changed = true;
        }
      }
    }
  }

  return {
    changed,
    next: {
      awaitingSync: false,
      blackout,
      intensity,
      lastBlackoutRev,
      lastIntensityRev,
      lastOperatorRev: rev,
      localBlackoutLatch: nextLatch,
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
