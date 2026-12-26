import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { afterEach, expect, jest, test } from "bun:test";

import { type FindingsResponse, type GetFindingsMessage } from "./types";

const bundle = await Bun.build({
  entrypoints: [import.meta.resolveSync("./content.ts")],
  target: "browser",
});
assert(bundle.outputs[0]);
const script = await bundle.outputs[0].text();
const coordinate = "fluncle://101.1.1A";

type PopupListener = (
  message: GetFindingsMessage,
  sender: unknown,
  reply: (result: FindingsResponse) => void,
) => void;

afterEach(() => {
  jest.useRealTimers();
});

async function openPage(text: string) {
  jest.useFakeTimers();
  const links: string[] = [];
  const requests: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
  const location = { href: "#start" };
  let popup: PopupListener;
  let navigate: () => void;
  let pendingText = text;

  runInNewContext(script, {
    AbortController,
    CSS: { escape: String },
    MutationObserver: class {
      observe() {}
    },
    NodeFilter: { SHOW_TEXT: 4 },
    chrome: {
      runtime: {
        onMessage: {
          addListener: (listener: PopupListener) => {
            popup = listener;
          },
        },
        sendMessage: async () => {},
      },
      storage: {
        onChanged: { addListener() {} },
        sync: { get: async () => ({ lensSettings: { showHoverCards: false } }) },
      },
    },
    clearTimeout,
    document: {
      body: {},
      createDocumentFragment: () => ({
        anchors: [] as string[],
        append(node: string | HTMLAnchorElement) {
          if (typeof node !== "string") {
            this.anchors.push(node.textContent);
          }
        },
      }),
      createElement: () => ({ setAttribute() {} }),
      createTreeWalker() {
        const node = {
          nodeValue: pendingText,
          replaceWith(fragment: { anchors: string[] }) {
            links.push(...fragment.anchors);
          },
        };
        const nodes = [node];
        return { nextNode: () => nodes.pop() };
      },
      querySelector: () => (links.length ? { isConnected: true } : null),
      querySelectorAll: () => [],
    },
    fetch() {
      const request = Promise.withResolvers<Response>();
      requests.push(request);
      return request.promise;
    },
    history: {},
    location,
    setTimeout,
    window: {
      addEventListener(_type: string, handler: () => void) {
        navigate = handler;
      },
    },
  });
  await jest.advanceTimersByTimeAsync(0);

  return {
    findings() {
      let response: FindingsResponse | undefined;
      popup({ type: "lens:get-findings" }, {}, (result) => {
        response = result;
      });
      assert(response);
      return response.findings;
    },
    links,
    async nextPage(nextText: string, keepLinks = false) {
      if (!keepLinks) {
        links.length = 0;
      }
      pendingText = nextText;
      location.href += "1";
      navigate();
      await jest.advanceTimersToNextTimerAsync();
    },
    requests,
  };
}

test("repeats share one pending request across scans and keep each link", async () => {
  const page = await openPage([coordinate, coordinate].join(" "));
  await page.nextPage(coordinate, true);
  expect(page.links).toEqual([coordinate, coordinate, coordinate]);
  expect(page.requests).toHaveLength(1);
  expect(page.findings().map((finding) => finding.state)).toEqual(["loading"]);
  assert(page.requests[0]);
  page.requests[0].resolve(Response.json({ track: { title: "Test" } }));
  await jest.advanceTimersByTimeAsync(0);
  expect(page.findings()[0]?.meta?.title).toBe("Test");
});

test("a late response cannot restore a finding after navigation", async () => {
  const page = await openPage(coordinate);
  await page.nextPage("");
  expect(page.findings()).toEqual([]);
  assert(page.requests[0]);
  page.requests[0].resolve(Response.json({ track: { title: "Old" } }));
  await jest.advanceTimersByTimeAsync(0);
  expect(page.findings()).toEqual([]);
});

test("a late failure cannot overwrite a new registration of the same ID", async () => {
  const page = await openPage(coordinate);
  await page.nextPage(coordinate);
  expect(page.requests).toHaveLength(2);
  assert(page.requests[0] && page.requests[1]);
  page.requests[1].resolve(Response.json({ track: { title: "New" } }));
  await jest.advanceTimersByTimeAsync(0);
  page.requests[0].reject(new Error("offline"));
  await jest.advanceTimersByTimeAsync(0);
  expect(page.findings()[0]?.meta?.title).toBe("New");
});
