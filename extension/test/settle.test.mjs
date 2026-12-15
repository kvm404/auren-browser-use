// settle() waits for a page to be quiet by running a script in it. It must not do that in a page the site lists
// block (a redirect or a click can land on one). Against the real observe.ts with a stand-in for the chrome API.
//   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

let url = "https://ok.test/";
const evaluated = [];
globalThis.chrome = {
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  debugger: {
    onDetach: { addListener() {} },
    onEvent: { addListener() {} },
    attach: async () => {},
    detach: async () => {},
    sendCommand: async (_target, method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F", url, loaderId: "L", securityOrigin: new URL(url).origin } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.evaluate") {
        evaluated.push(params.expression);
        return { result: { value: true } };
      }
      return {};
    },
  },
  tabs: { onRemoved: { addListener() {} }, query: async () => [{ id: 7 }], get: async () => ({ id: 7, url }) },
  storage: { session: { get: async () => ({ holds: { 7: { session: "s", how: "opened" } } }), set: async () => {} } },
};

const src = new URL("../src/", import.meta.url).pathname;
const bundle = await build({
  stdin: { contents: 'export * as observe from "./observe"; export * as debug from "./debugger"; export * as tabs from "./tabs"; export * as policy from "./policy";', resolveDir: src, loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent",
});
const { observe, debug, tabs, policy } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
await tabs.load();
policy.setPolicy({ allow: [], block: ["blocked.test"], upload_dirs: [], idle_detach: 30, cursor: false });
debug.watch();

const loaded = () => ({ nav: false, loaded: true, gen: debug.generation(7), fetching: new Set(), stop() {} });
const probes = () => evaluated.splice(0).filter((x) => x.includes("MutationObserver")).length;

test("it runs its script in a page the lists allow", async () => {
  url = "https://ok.test/";
  assert.equal(await observe.settle(7, loaded()), true);
  assert.ok(probes() > 0);
});

test("it runs nothing in a page the lists block, and says it didn't get quiet", async () => {
  url = "https://blocked.test/";
  assert.equal(await observe.settle(7, loaded()), false);
  assert.equal(probes(), 0);
});

test("it looks again before each run, so a page that moves to a blocked site meanwhile gets none", async () => {
  url = "https://ok.test/";
  const w = loaded();
  const seen = [];
  // a request the action started is still out after the first quiet, and the page moves to a blocked site while
  // settle waits for it: the second look must not run in the new page
  w.fetching.add("r1");
  const send = chrome.debugger.sendCommand;
  chrome.debugger.sendCommand = async (t, method, params) => {
    const r = await send(t, method, params);
    if (method === "Runtime.evaluate" && params.expression.includes("MutationObserver")) (seen.push(1), (url = "https://blocked.test/"), setTimeout(() => w.fetching.delete("r1"), 60));
    return r;
  };
  try {
    assert.equal(await observe.settle(7, w), false);
  } finally {
    chrome.debugger.sendCommand = send;
  }
  assert.equal(seen.length, 1);
});
