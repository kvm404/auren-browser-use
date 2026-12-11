// The user's Cancel and turn.end, against the real debugger.ts with a stand-in for the chrome API. A headless
// browser has no "started debugging" bar to press Cancel on, so this is the one place that path is exercised.
//   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const handlers = {};
globalThis.chrome = {
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  debugger: {
    onDetach: { addListener: (f) => (handlers.detach = f) },
    onEvent: { addListener() {} },
    attach: async () => {},
    detach: async () => {},
    sendCommand: async () => ({}),
  },
  tabs: { onRemoved: { addListener() {} }, query: async () => [{ id: 7 }], get: async () => ({ id: 7 }) },
  storage: { session: { get: async () => ({ holds: { 7: { session: "s", how: "opened" } } }), set: async () => {} } },
};

const src = new URL("../src/", import.meta.url).pathname;
const bundle = await build({
  stdin: { contents: 'export * as debug from "./debugger"; export * as tabs from "./tabs";', resolveDir: src, loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent",
});
const { debug, tabs } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));

test("turn.end clears the user's Cancel, unless it keeps it", async () => {
  await tabs.load();
  debug.watch();
  await debug.attach(7, "s");
  handlers.detach({ tabId: 7 }, "canceled_by_user"); // the user presses Cancel on the debugging bar
  await assert.rejects(debug.attach(7, "s"), { code: "user_cancelled" });

  // keep_cancel: the debugger is let go as usual, the Cancel stays
  assert.deepEqual(await debug.turnEnd("s", true), { detached: [] });
  await assert.rejects(debug.attach(7, "s"), { code: "user_cancelled" });

  // the next turn.end without it clears the Cancel
  await debug.turnEnd("s");
  await debug.attach(7, "s");
  assert.deepEqual(debug.attachedTabs(), [7]);
  assert.deepEqual(await debug.turnEnd("s", true), { detached: [7] });
  assert.deepEqual(debug.attachedTabs(), []);

  // A tab released after its Cancel: a kept Cancel stays in the session's turn, so a later turn.end finds it.
  await debug.attach(7, "s");
  handlers.detach({ tabId: 7 }, "canceled_by_user");
  await tabs.release("s", 7);
  await debug.turnEnd("s", true);
  await debug.turnEnd("s", true);
  await assert.rejects(debug.attach(7, "s"), { code: "user_cancelled" });
  await debug.turnEnd("s");
  await debug.attach(7, "s");
  await debug.turnEnd("s");
});
