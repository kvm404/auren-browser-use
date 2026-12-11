// arm(): once its listeners are in the page, a failure takes them out again. Against the real element.ts with a
// stand-in for the chrome API: a dialog opening at that instant can't be staged in a browser.
//   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

let title = "Ann", dialogOnName = false, armSource = "", onEvent;
const evaluated = [];
const frame = { id: "F", url: "https://a.test/", loaderId: "L", securityOrigin: "https://a.test" };
const replies = {
  "Page.getFrameTree": { frameTree: { frame } },
  "Page.createIsolatedWorld": { executionContextId: 1 },
  "DOM.resolveNode": { object: { objectId: "o" } },
  "Runtime.callFunctionOn": { result: { value: { token: "tok" } } },
  "Runtime.evaluate": { result: {} },
  "Accessibility.getPartialAXTree": { nodes: [{ backendDOMNodeId: 5, role: { value: "clickable" }, name: { value: "" } }] },
  "Accessibility.queryAXTree": { nodes: [{ name: { value: "Send" } }] },
};
globalThis.chrome = {
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  debugger: {
    onDetach: { addListener() {} },
    onEvent: { addListener: (f) => (onEvent = f) },
    sendCommand: async (_target, method, params) => {
      if (method === "Runtime.evaluate") evaluated.push(params.expression);
      if (method === "Runtime.callFunctionOn") armSource = params.functionDeclaration;
      if (method === "Accessibility.queryAXTree" && dialogOnName) {
        onEvent({ tabId: 7 }, "Page.javascriptDialogOpening", { type: "alert", message: "" });
        await new Promise((r) => setTimeout(r, 100));
      }
      return replies[method];
    },
  },
  tabs: { onRemoved: { addListener() {} }, query: async () => [{ id: 7 }], get: async () => ({ id: 7, url: frame.url, title }) },
  storage: { session: { get: async () => ({ holds: { 7: { session: "s", how: "opened" } } }), set: async () => {} } },
};

const src = new URL("../src/", import.meta.url).pathname;
const bundle = await build({
  stdin: { contents: 'export * as el from "./element"; export * as debug from "./debugger"; export * as tabs from "./tabs"; export * as policy from "./policy";', resolveDir: src, loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent",
});
const { el, debug, tabs, policy } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
await tabs.load();
policy.setPolicy({ allow: [], block: [], upload_dirs: [], idle_detach: 30 });
debug.watch();

const target = { ref: "e1", backendNodeId: 5, frameId: "F", loaderId: "L", role: "clickable", name: "Send", shown: "clickable", frame };
const arm = (expect) => el.arm(7, "s", target, expect, { types: ["keydown"] });
const removed = () => evaluated.splice(0).some((x) => x.includes("s.off()"));

test("a dialog during the name read after arming removes the listeners", async () => {
  dialogOnName = true;
  await assert.rejects(arm(), { code: "dialog_open" });
  dialogOnName = false;
  assert.ok(!removed()); // the page can't answer while the dialog is open
  onEvent({ tabId: 7 }, "Page.javascriptDialogClosed", {});
  await new Promise((r) => setTimeout(r, 50)); // the removal runs after the close, not inside it
  assert.ok(removed());
});

test("the title read after arming says what the title is", async () => {
  title = "Bob";
  await assert.rejects(arm({ title: "Ann" }), (e) => e.code === "expect_failed" && e.data.actual === "Bob");
  assert.ok(removed());
  title = "Ann";
});

test("removing the listeners clears their timer", async () => {
  await arm();
  const cleared = [];
  const page = vm.createContext({
    window: { addEventListener() {}, removeEventListener() {} },
    location: { href: frame.url }, document: { title: "" }, ShadowRoot: class {},
    setTimeout: () => 42, clearTimeout: (id) => cleared.push(id),
    button: { tagName: "BUTTON", isConnected: true, textContent: "Send", labels: [], getAttribute: () => null, getRootNode: () => ({}) },
  });
  const { token } = vm.runInContext(`(${armSource}).call(button, null, {types: ["keydown"]})`, page);
  vm.runInContext(`__abuArms["${token}"].off()`, page);
  assert.deepEqual(cleared, [42]);
});
