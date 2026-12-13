// Races in tabs.ts that a real browser can't be made to hit on cue, against the real code with a stand-in for the
// chrome API.
//   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const live = new Map(); // tab id → tab
const add = (id, url, more = {}) => live.set(id, { id, url, title: "", status: "complete", groupId: -1, windowId: 1, ...more }).get(id);
let nextTab = 100, nextGroup = 500;
const groups = new Map(); // group id → group
const joins = []; // every chrome.tabs.group call
let refuse = () => {}; // runs before a grouping: throws to refuse it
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
    group: async ({ tabIds, groupId, createProperties }) => {
      joins.push({ tab: tabIds, group: groupId });
      refuse();
      const id = groupId ?? nextGroup++;
      if (!groups.has(id)) groups.set(id, { id, title: "", color: "grey", windowId: createProperties.windowId });
      live.get(tabIds).groupId = id;
      return id;
    },
  },
  tabGroups: {
    get: async (id) => (groups.has(id) ? { ...groups.get(id) } : Promise.reject(new Error("No group with id"))),
    query: async ({ windowId }) => [...groups.values()].filter((g) => g.windowId === windowId),
    update: async (id, change) => Object.assign(groups.get(id), change),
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
  assert.equal(r.new_window, false);
  assert.equal(r.url, "https://a.test/page");
  assert.equal(tabs.holdOf(1).asked, undefined, "the other page isn't remembered as where that URL leads");
  live.delete(r.tab);
  live.delete(1);
});

test("open: new_window asks for focus even with a normal window open, but reuse still comes first", async (t) => {
  const url = "https://a.test/window";
  const created = [];
  chrome.windows.create = async (options) => {
    created.push(options);
    return { tabs: [add(nextTab++, options.url, { windowId: created.length + 1 })] };
  };
  t.after(() => delete chrome.windows.create);
  const r = await tabs.open("s", { url, new_window: true, group: false });
  assert.deepEqual(created, [{ url, focused: true, type: "normal" }]);
  assert.equal(r.new_window, true);
  assert.equal(r.focus_may_move, true);
  assert.equal(tabs.holdOf(r.tab).how, "opened");

  const again = await tabs.open("s", { url, new_window: true, group: false });
  assert.equal(again.tab, r.tab);
  assert.equal(again.new_window, false);
  assert.equal(again.focus_may_move, false);
  assert.equal(created.length, 1);

  // With no normal window, the default still asks for an unfocused one.
  t.mock.method(chrome.windows, "getLastFocused", async () => undefined);
  const fallback = await tabs.open("s", { url, new_tab: true, group: false });
  assert.deepEqual(created[1], { url, focused: false, type: "normal" });
  assert.equal(fallback.new_window, true);
  assert.equal(fallback.focus_may_move, true);
  await tabs.release("s", r.tab);
  await tabs.release("s", fallback.tab);
  live.delete(r.tab);
  live.delete(fallback.tab);
});

test("grouping: a tab the user drags into a group of their own isn't moved out by the retry", async () => {
  groups.set(7, { id: 7, title: "mine", color: "red", windowId: 1 });
  for (const drop of [{ groupId: 7 }, { windowId: 2 }]) {
    const tab = add(2, "https://a.test/dragged");
    joins.length = 0;
    // Chrome refuses while the user drags; they let go before the next try
    refuse = () => {
      refuse = () => {};
      Object.assign(tab, drop);
      throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
    };
    await tabs.claim("s", 2, "job");
    assert.equal(joins.length, 1, "no second try");
    assert.equal(tab.groupId, drop.groupId ?? -1);
    await tabs.release("s", 2);
    live.delete(2);
  }
  groups.clear();
});

test("grouping: a group of the user's keeps its protection when joining it fails", async () => {
  groups.set(9, { id: 9, title: "job", color: "red", windowId: 1 });
  add(3, "https://a.test/joins");
  refuse = () => { throw new Error("grouping failed"); };
  assert.equal((await tabs.claim("s", 3, "job")).group, null);
  refuse = () => {};
  const theirs = add(4, "https://a.test/theirs", { groupId: 9 });
  joins.length = 0;
  assert.equal((await tabs.claim("s", 4, "other")).group.title, "job");
  assert.equal(theirs.groupId, 9);
  assert.deepEqual(joins, []);
});
