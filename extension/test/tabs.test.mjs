// Races in tabs.ts that a real browser can't be made to hit on cue, against the real code with a stand-in for the
// chrome API.
//   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const live = new Map(); // tab id → tab
const add = (id, url, more = {}) => live.set(id, { id, url, title: "", status: "complete", groupId: -1, windowId: 1, ...more }).get(id);
let nextTab = 100;
const noop = async () => {};
globalThis.chrome = {
  action: { setBadgeText: noop, setBadgeBackgroundColor: noop },
  storage: { session: { get: async () => ({}), set: noop } },
  webNavigation: { onErrorOccurred: { addListener() {}, removeListener() {} }, getFrame: async () => ({}) },
  windows: { getLastFocused: async () => ({ id: 1, type: "normal" }), get: async (id) => ({ id, type: "normal" }) },
  tabs: {
    query: async () => [...live.values()].map((t) => ({ ...t })),
    get: async (id) => (live.has(id) ? { ...live.get(id) } : Promise.reject(new Error("No tab with id"))),
    create: async ({ url, windowId }) => ({ ...add(nextTab++, url, { windowId }) }),
    update: noop,
  },
};

const src = new URL("../src/", import.meta.url).pathname;
const bundle = await build({
  stdin: { contents: 'export * as tabs from "./tabs"; export * as policy from "./policy"; export * as queue from "./queue";', resolveDir: src, loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent",
});
const { tabs, policy, queue } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
await tabs.load();
policy.setPolicy({ allow: [], block: [], upload_dirs: [], idle_detach: 30 });

test("open: a tab that a running navigation takes elsewhere isn't reused", async () => {
  const tab = add(1, "https://a.test/page");
  await tabs.claim("s", 1, false);
  // a navigation holds the tab's queue: open() picks the tab by the URL it still shows
  let finish;
  void queue.inTab(1, () => new Promise((ok) => (finish = ok)).then(() => (tab.url = "https://a.test/elsewhere")));
  const opening = tabs.open("s", { url: "https://a.test/page", group: false });
  await new Promise((r) => setTimeout(r, 20));
  finish();
  const r = await opening;
  assert.notEqual(r.tab, 1);
  assert.equal(r.url, "https://a.test/page");
  assert.equal(tabs.holdOf(1).asked, undefined, "the other page isn't remembered as where that URL leads");
  live.delete(r.tab);
  live.delete(1);
});
