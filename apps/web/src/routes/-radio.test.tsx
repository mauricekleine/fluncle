import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RadioNowPlaying } from "@/lib/tracks";

const fetchRadioNowPlaying = vi.fn<(signal?: AbortSignal) => Promise<RadioNowPlaying>>();

vi.mock("@/lib/tracks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tracks")>();
  return {
    ...actual,
    fetchRadioNowPlaying: (signal?: AbortSignal) => fetchRadioNowPlaying(signal),
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Link: "a",
}));

type Listener = (event: FakeEvent) => void;

class FakeEvent {
  bubbles: boolean;
  cancelable: boolean;
  currentTarget: FakeNode | null = null;
  defaultPrevented = false;
  target: FakeNode | null = null;
  type: string;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
    this.cancelable = init?.cancelable ?? false;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {}
}

class FakeNode {
  childNodes: FakeNode[] = [];
  nodeName: string;
  nodeType: number;
  nodeValue: string | null = null;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  private listeners = new Map<string, Set<Listener>>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) {
      return null;
    }
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) {
      return null;
    }
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) {
      return this.nodeValue ?? "";
    }
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    if (this.nodeType === 3) {
      this.nodeValue = value;
      return;
    }
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes = [];
    if (value && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, reference: FakeNode | null): T {
    if (!reference) {
      return this.appendChild(child);
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    const idx = this.childNodes.indexOf(reference);
    if (idx < 0) {
      return this.appendChild(child);
    }
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: FakeEvent): boolean {
    if (!event.target) {
      event.target = this;
    }
    const chain: FakeNode[] = [this];
    let parent = this.parentNode;
    while (event.bubbles && parent) {
      chain.push(parent);
      parent = parent.parentNode;
    }
    for (const cur of chain) {
      event.currentTarget = cur;
      const set = cur.listeners.get(event.type);
      if (set) {
        for (const fn of Array.from(set)) {
          fn(event);
        }
      }
    }
    return !event.defaultPrevented;
  }
}

class FakeElement extends FakeNode {
  attributesMap = new Map<string, string>();
  currentTime = 0;
  disabled = false;
  duration = 20;
  load = vi.fn();
  muted = false;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  pause = vi.fn(() => {
    this.paused = true;
  });
  paused = true;
  play = vi.fn(() => {
    this.paused = false;
    return Promise.resolve();
  });
  playbackRate = 1;
  readyState = 0;
  seeking = false;
  style: Record<string, string> = {};
  tagName: string;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get className(): string {
    return this.attributesMap.get("class") ?? "";
  }

  set className(value: string) {
    this.attributesMap.set("class", value);
  }

  get src(): string {
    return this.attributesMap.get("src") ?? "";
  }

  set src(value: string) {
    this.attributesMap.set("src", value);
  }

  getAttribute(name: string): string | null {
    return this.attributesMap.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributesMap.has(name);
  }

  removeAttribute(name: string): void {
    this.attributesMap.delete(name);
  }

  setAttribute(name: string, value: string): void {
    this.attributesMap.set(name, String(value));
  }

  setAttributeNS(_namespace: string | null, name: string, value: string): void {
    this.attributesMap.set(name, String(value));
  }

  queryAllByTag(tagName: string): FakeElement[] {
    const upper = tagName.toUpperCase();
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      if (node instanceof FakeElement && node.tagName === upper) {
        out.push(node);
      }
      for (const child of node.childNodes) {
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  activeElement: FakeElement | null = null;
  body: FakeElement;
  defaultView: Record<string, unknown> = {};
  documentElement: FakeElement;
  fullscreenElement: FakeElement | null = null;
  head: FakeElement;
  visibilityState = "visible";

  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createComment(text: string): FakeNode {
    const node = new FakeNode(8, "#comment", this);
    node.nodeValue = text;
    return node;
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  createElementNS(namespace: string, tagName: string): FakeElement {
    const el = new FakeElement(tagName, this);
    el.namespaceURI = namespace;
    return el;
  }

  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, "#text", this);
    node.nodeValue = text;
    return node;
  }
}

class FakeIFrameElement extends FakeElement {}

function installFakeDom() {
  const doc = new FakeDocument();
  const win: Record<string, unknown> = {
    Element: FakeElement,
    Event: FakeEvent,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    Node: FakeNode,
    addEventListener: doc.addEventListener.bind(doc),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    document: doc,
    matchMedia: () => ({
      addEventListener: () => {},
      addListener: () => {},
      matches: false,
      media: "",
      removeEventListener: () => {},
      removeListener: () => {},
    }),
    navigator: globalThis.navigator,
    removeEventListener: doc.removeEventListener.bind(doc),
    requestAnimationFrame: (cb: (time: number) => void) => setTimeout(() => cb(Date.now()), 0),
    setInterval: globalThis.setInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
  };
  doc.defaultView = win;

  const globals = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const assign = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globals, key));
    Object.defineProperty(globals, key, {
      configurable: true,
      value,
      writable: true,
    });
  };

  assign("IS_REACT_ACT_ENVIRONMENT", true);
  assign("window", win);
  assign("document", doc);
  assign("HTMLElement", FakeElement);
  assign("HTMLIFrameElement", FakeIFrameElement);
  assign("Element", FakeElement);
  assign("Node", FakeNode);

  return {
    doc,
    restore() {
      for (const [key, desc] of saved) {
        if (desc) {
          Object.defineProperty(globals, key, desc);
        } else {
          delete globals[key];
        }
      }
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

const observationUrl = "https://found.fluncle.com/001.1.1A/observation.mp3?v=1";

function radioSlot(): RadioNowPlaying {
  return {
    currentTrack: {
      addedAt: "2026-06-10T00:00:00.000Z",
      addedToSpotify: true,
      artists: ["Calibre"],
      durationMs: 240_000,
      enrichmentStatus: "done",
      logId: "001.1.1A",
      observationAudioUrl: observationUrl,
      observationDurationMs: 20_000,
      postedToTelegram: true,
      spotifyUrl: "https://open.spotify.com/track/track-a",
      title: "Signal",
      trackId: "track-a",
      videoSquaredAt: "2026-06-10T00:00:00.000Z",
    },
    offsetMs: 4_000,
    scheduleVersion: "1:2026-06-10T00:00:00.000Z",
    serverEpochMs: Date.now(),
    totalLoopDurationMs: 20_000,
    trackCount: 1,
  };
}

describe("RadioPage persistent audio element", () => {
  let dom: ReturnType<typeof installFakeDom>;

  beforeEach(() => {
    fetchRadioNowPlaying.mockReset();
    vi.useFakeTimers();
    dom = installFakeDom();
  });

  afterEach(() => {
    dom.restore();
    vi.useRealTimers();
  });

  it("keeps the exact same audio DOM node from the Begin gesture through first slot arrival", async () => {
    const slotDeferred = deferred<RadioNowPlaying>();
    fetchRadioNowPlaying.mockReturnValueOnce(slotDeferred.promise);

    const { RadioPage } = await import("./radio");
    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    await act(async () => {
      root.render(<RadioPage />);
    });

    const initialAudios = container.queryAllByTag("audio");
    expect(initialAudios).toHaveLength(1);
    const unlockedAudio = initialAudios[0];
    expect(unlockedAudio).toBeDefined();

    const beginButton = container
      .queryAllByTag("button")
      .find((button) => button.textContent.trim() === "Begin");
    expect(beginButton).toBeDefined();

    await act(async () => {
      beginButton?.dispatchEvent(new FakeEvent("click", { bubbles: true, cancelable: true }));
    });

    expect(unlockedAudio?.play).toHaveBeenCalledTimes(1);
    expect(container.queryAllByTag("audio")).toHaveLength(1);
    expect(container.queryAllByTag("audio")[0]).toBe(unlockedAudio);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
      expect(fetchRadioNowPlaying.mock.calls[0]?.[0]?.aborted).toBe(false);
      slotDeferred.resolve(radioSlot());
      await slotDeferred.promise;
    });

    const stageMain = container
      .queryAllByTag("main")
      .find((el) => el.className.includes("radio-stage"));
    expect(stageMain).toBeDefined();

    const postSlotAudios = container.queryAllByTag("audio");
    expect(postSlotAudios).toHaveLength(1);
    expect(postSlotAudios[0]).toBe(unlockedAudio);
    expect(postSlotAudios[0]?.src).toBe(observationUrl);

    await act(async () => {
      root.unmount();
    });
  });

  async function beginNearBoundary() {
    fetchRadioNowPlaying
      .mockResolvedValueOnce({ ...radioSlot(), offsetMs: 19_400 })
      .mockRejectedValue(new TypeError("offline"));
    const { RadioPage } = await import("./radio");
    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () => root.render(<RadioPage />));
    await act(async () => {
      container
        .queryAllByTag("button")[0]
        ?.dispatchEvent(new FakeEvent("click", { bubbles: true }));
    });
    return { container, root };
  }

  it.each([11_000, 14_000])("continues playback when every lookup takes %i ms", async (delay) => {
    const { RadioPage } = await import("./radio");
    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    let completed = 0;
    fetchRadioNowPlaying.mockImplementation(async (signal) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason);
        });
      });
      completed += 1;
      const slot = radioSlot();
      return {
        ...slot,
        currentTrack: { ...slot.currentTrack, observationAudioUrl: `/slot-${completed}.mp3` },
      };
    });
    await act(async () => root.render(<RadioPage />));
    await act(async () => {
      container
        .queryAllByTag("button")[0]
        ?.dispatchEvent(new FakeEvent("click", { bubbles: true }));
    });
    for (let second = 0; second < 120; second += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    }
    expect(completed).toBeGreaterThanOrEqual(4);
    expect(container.queryAllByTag("output")).toHaveLength(0);
    expect(container.queryAllByTag("audio")[0]?.src).not.toBe("/slot-1.mp3");
    await act(async () => root.unmount());
  });

  it("paces failed boundary requests through resync and immediately rejoins when online", async () => {
    const { container, root } = await beginNearBoundary();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7100);
    });
    expect(fetchRadioNowPlaying.mock.calls.length).toBeGreaterThan(2);
    expect(fetchRadioNowPlaying.mock.calls.length).toBeLessThanOrEqual(4);

    const before = fetchRadioNowPlaying.mock.calls.length;
    const recovery = deferred<RadioNowPlaying>();
    fetchRadioNowPlaying.mockReturnValueOnce(recovery.promise);
    await act(async () => {
      dom.doc.dispatchEvent(new FakeEvent("online"));
      dom.doc.dispatchEvent(new FakeEvent("online"));
      expect(fetchRadioNowPlaying).toHaveBeenCalledTimes(before + 1);
      await vi.advanceTimersByTimeAsync(2200);
    });
    expect(fetchRadioNowPlaying).toHaveBeenCalledTimes(before + 1);
    await act(async () => {
      recovery.resolve({
        ...radioSlot(),
        currentTrack: { ...radioSlot().currentTrack, observationAudioUrl: "/recovered.mp3" },
      });
    });
    expect(container.queryAllByTag("audio")[0]?.src).toBe("/recovered.mp3");
    await act(async () => root.unmount());
    dom.doc.dispatchEvent(new FakeEvent("online"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchRadioNowPlaying).toHaveBeenCalledTimes(before + 1);
  });

  it("keeps retrying across the skew poll and recovers without an online event", async () => {
    const { container, root } = await beginNearBoundary();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_100);
    });
    const attempts = fetchRadioNowPlaying.mock.calls.length;
    expect(attempts).toBeLessThanOrEqual(9);
    expect(container.queryAllByTag("output")).toHaveLength(1);

    fetchRadioNowPlaying.mockImplementation(async () => radioSlot());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8200);
    });
    expect(fetchRadioNowPlaying).toHaveBeenCalledTimes(attempts + 1);
    expect(container.queryAllByTag("output")).toHaveLength(0);
    await act(async () => root.unmount());
  });
});
