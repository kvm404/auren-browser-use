/**
 * Tabs and who holds them (docs/architecture.md, Tabs and ownership). The record lives in
 * chrome.storage.session: it survives service-worker restarts and dies with the browser, like tab ids.
 */
import { openDialog } from "./debugger";
import { fail } from "./errors";
import { allows } from "./policy";
import { emit } from "./link";
import { inTab } from "./queue";

export type How = "opened" | "claimed";
export interface Hold { session: string; how: How; opened_by?: string }

let holds = new Map<number, Hold>();
let loaded: Promise<void> | null = null;

export function load(): Promise<void> {
  loaded ??= chrome.storage.session.get("holds").then(async (v) => {
    const saved = (v.holds ?? {}) as Record<string, Hold>;
    const live = new Set((await chrome.tabs.query({})).map((t) => t.id));
    holds = new Map(Object.entries(saved).map(([k, h]) => [Number(k), h] as [number, Hold]).filter(([k]) => live.has(k)));
  });
  return loaded;
}

const save = () => chrome.storage.session.set({ holds: Object.fromEntries(holds) });

export const holdOf = (tab: number) => holds.get(tab);
export const heldBy = (session: string) => [...holds].filter(([, h]) => h.session === session).map(([t, h]) => ({ tab: t, how: h.how }));
export const sessionOf = (tab: number) => holds.get(tab)?.session;
export const anyHeld = () => holds.size > 0;

export function allHolds(): Record<string, { tab: number; how: How }[]> {
  const out: Record<string, { tab: number; how: How }[]> = {};
  for (const [tab, h] of holds) (out[h.session] ??= []).push({ tab, how: h.how });
  return out;
}

async function getTab(tab: number): Promise<chrome.tabs.Tab> {
  if (typeof tab !== "number") fail("bad_request", "tab must be a number");
  try {
    return await chrome.tabs.get(tab);
  } catch {
    return fail("no_tab", "there is no tab with that id (it was closed)");
  }
}

/** The tab, if this session holds it. */
export async function held(tab: number, session: string): Promise<chrome.tabs.Tab> {
  const t = await getTab(tab);
  const h = holds.get(tab);
  if (!h || h.session !== session) fail("not_held", "this session doesn't hold that tab: open it or claim it first");
  return t;
}

export async function list() {
  const windows = await chrome.windows.getAll({ populate: true });
  const tabs = windows.flatMap((w) =>
    (w.tabs ?? []).map((t) => ({
      tab: t.id,
      window: w.id,
      window_type: w.type,
      active: t.active,
      url: t.url ?? "",
      title: t.title ?? "",
      held: holds.has(t.id!) ? { session: holds.get(t.id!)!.session, how: holds.get(t.id!)!.how } : null,
    })),
  );
  return { tabs, untrusted: true };
}

/**
 * Watches for top-frame loads that fail (net::ERR_CONNECTION_REFUSED, ERR_NAME_NOT_RESOLVED, ...: the tab then
 * shows Chrome's error page) until stopped; `of(tab)` is the last one. ERR_ABORTED is left out: that's a load
 * another one replaced, or a download.
 */
export function netErrors() {
  const seen = new Map<number, string>();
  const on = (d: chrome.webNavigation.WebNavigationFramedErrorCallbackDetails) => {
    if (d.frameId === 0 && d.error !== "net::ERR_ABORTED") seen.set(d.tabId, d.error);
  };
  chrome.webNavigation.onErrorOccurred.addListener(on);
  return { of: (tab: number) => seen.get(tab), stop: () => chrome.webNavigation.onErrorOccurred.removeListener(on) };
}

export async function open(session: string, url: string, active = false) {
  if (typeof url !== "string" || !url) fail("bad_request", "tabs.open needs a url");
  if (!allows(url)) fail("blocked_site", "that site is blocked by the site lists, or isn't http(s)");
  const errors = netErrors(); // before the tab exists: a refused connection fails fast
  try {
    return await openTab(session, url, active, errors);
  } finally {
    errors.stop();
  }
}

async function openTab(session: string, url: string, active: boolean, errors: ReturnType<typeof netErrors>) {
  let tab: chrome.tabs.Tab;
  let focusMayMove = false;
  const normal = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
  if (normal?.id !== undefined && normal.type === "normal") {
    tab = await chrome.tabs.create({ windowId: normal.id, url, active: Boolean(active) });
  } else {
    // Only app windows (or none): a new normal window, asked not to take focus. Window managers may still focus it.
    const w = await chrome.windows.create({ url, focused: false, type: "normal" });
    tab = w!.tabs![0];
    focusMayMove = true;
  }
  holds.set(tab.id!, { session, how: "opened", opened_by: session });
  await save();
  const done = await settled(tab.id!, 10_000);
  const t = await chrome.tabs.get(tab.id!).catch(() => tab);
  const net = errors.of(tab.id!);
  return { tab: tab.id, url: t.url || t.pendingUrl || url, title: t.title ?? "", focus_may_move: focusMayMove, ...(done ? {} : { loading: true }),
    ...(net ? { net_error: net } : {}), untrusted: true };
}

/** Waits up to `ms` for the tab's navigation to commit and its load to finish (no debugger needed); false if it didn't. */
export async function settled(tab: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    const t = await chrome.tabs.get(tab).catch(() => fail("no_tab", "there is no tab with that id (it was closed)"));
    if (!t.pendingUrl && t.status === "complete") return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function claim(session: string, tab: number) {
  const t = await getTab(tab);
  const h = holds.get(tab);
  if (h && h.session !== session) fail("held_by_other", "another session holds that tab");
  if (!h) {
    holds.set(tab, { session, how: "claimed" });
    await save();
  }
  return { tab, url: t.url ?? "", title: t.title ?? "", untrusted: true };
}

export async function release(session: string, tab: number) {
  await held(tab, session);
  holds.delete(tab);
  await save();
  return {};
}

/** The session is gone (its agent exited): every tab it held goes back to the user, after any running action.
 * `letGo` (the detach) runs in the same queue step as the release, so nothing can attach in between. */
export async function endSession(session: string, letGo: (tab: number) => Promise<unknown>) {
  const mine = heldBy(session).map((h) => h.tab);
  await Promise.all(mine.map((tab) => inTab(tab, async () => {
    if (holds.get(tab)?.session !== session) return;
    await letGo(tab);
    holds.delete(tab);
  })));
  await save();
  return { released: mine };
}

export async function close(session: string, tab: number) {
  await held(tab, session);
  if (holds.get(tab)!.how !== "opened") fail("not_opened", "abu didn't open that tab (it is claimed, or a page opened it): release it instead of closing it");
  // A "Leave site?" dialog from an earlier close is still up: removing again would make Chrome leave without asking.
  if (openDialog(tab)?.type === "beforeunload") fail("dialog_open", "a JavaScript dialog blocks the page: answer it with dialog.answer", "no");
  // Not awaited: while a "Leave site?" dialog is open, remove() doesn't settle until someone answers it, and the
  // poll below is what tells the caller. The tab stays held; onRemoved lets go of it once it's really gone.
  void chrome.tabs.remove(tab).catch(() => {});
  for (let i = 0; i < 20; i++) {
    if (!(await chrome.tabs.get(tab).then(() => true, () => false))) {
      holds.delete(tab);
      await save();
      return { closed: true };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return fail("dialog_open", "the tab didn't close: the page is probably asking to confirm leaving", "unknown");
}

export async function activate(session: string, tab: number) {
  await held(tab, session);
  await chrome.tabs.update(tab, { active: true });
  return {};
}

/** Page-opened tabs (target=_blank, window.open, noopener too) go to whoever holds the tab that opened them, as
 * `claimed`: usable, but abu didn't open them (a page did, maybe the user's own), so they are never closed.
 * The source comes from webNavigation: `tabs.onCreated`'s `openerTabId` is a tab-strip hint that can name the
 * active tab instead of the one whose page opened the new tab, which would hand the tab to the wrong session. */
async function adopt(tab: number, opener: number, url: string) {
  await load();
  const h = holds.get(opener);
  if (!h || holds.has(tab)) return;
  holds.set(tab, { session: h.session, how: "claimed" });
  await save();
  emit("tab.opened", { tab, opener, url, untrusted: true }, h.session);
}

export function watch() {
  chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => adopt(d.tabId, d.sourceTabId, d.url));
  chrome.tabs.onRemoved.addListener(async (tab) => {
    await load();
    const h = holds.get(tab);
    if (!h) return;
    holds.delete(tab);
    await save();
    emit("tab.closed", { tab }, h.session);
  });
}
