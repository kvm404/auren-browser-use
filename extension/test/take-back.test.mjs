// The popup's "Take back", against the real tabs.ts with a stand-in for the chrome API: it works in a worker that
// has only just started, and the session hears tab.released before anything can answer that the tab is unheld (a
// browser can't be held between those two steps).
//   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

let stored;
globalThis.chrome = {
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  tabs: { query: async () => [{ id: 7 }] },
  storage: { session: {
    get: async () => ({ holds: { 7: { session: "s", how: "claimed" } } }),
    set: () => new Promise((ok) => (stored = ok)), // a save that hasn't landed yet
  } },
};

const src = new URL("../src/", import.meta.url).pathname;
const bundle = await build({
  stdin: { contents: 'export * as tabs from "./tabs"; export * as link from "./link";', resolveDir: src, loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent",
});
const { tabs, link } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));

test("take back: before the record was loaded, and heard before the save", async () => {
  const sent = [];
  link.setSender((m) => sent.push(m));
  const done = tabs.takeBack(7, async () => {});
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(tabs.holdOf(7), undefined);
  assert.deepEqual(sent, [{ event: "tab.released", params: { tab: 7, by: "user" }, session: "s" }]);
  stored?.();
  assert.equal(await done, true);
});
