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
/** `group`: the title of the abu tab group the tab was put in, or false when `--no-group` opted out. `asked` and
 * `landed`: urlKey() of the URL open() was given and of the other page it ended on (localhost:3000 → /login), so
 * the URL the agent asks for finds the tab while it still shows that page. */
export interface Hold { session: string; how: How; opened_by?: string; group?: string | false; asked?: string; landed?: string }
export interface Group { title: string; color: string }

let holds = new Map<number, Hold>();
/** Each session's tab groups, keyed `session\ntitle\nwindowId` → groupId (a group can't span windows). One flat
 * key with newlines in it can never be "__proto__" or "constructor", whatever title the agent picks. */
let groups: Record<string, number> = {};
const groupKey = (session: string, title: string, win: number) => `${session}\n${title}\n${win}`;
/** Every group abu made or joined, kept after its session ends. Any other group is the user's own. */
let ours: number[] = [];
/** Tabs each session let go of (released, or the user took them back): open() won't claim them again on its
 * own; an explicit tabs.claim still can. tab → sessions. */
let returned: Record<string, string[]> = {};
let loaded: Promise<void> | null = null;

export function load(): Promise<void> {
  loaded ??= chrome.storage.session.get(["holds", "groups", "returned", "ours"]).then(async (v) => {
    const saved = (v.holds ?? {}) as Record<string, Hold>;
    const live = new Set((await chrome.tabs.query({})).map((t) => t.id));
    holds = new Map(Object.entries(saved).map(([k, h]) => [Number(k), h] as [number, Hold]).filter(([k]) => live.has(k)));
    const g = (v.groups ?? {}) as Record<string, unknown>;
    groups = Object.fromEntries(Object.entries(g).filter(([k, id]) => k.includes("\n") && typeof id === "number")) as typeof groups;
    returned = Object.fromEntries(Object.entries((v.returned ?? {}) as typeof returned).filter(([k]) => live.has(Number(k))));
    ours = (v.ours ?? []) as number[];
    badge();
  });
  return loaded;
}

const save = () => (badge(), chrome.storage.session.set({ holds: Object.fromEntries(holds), groups, returned, ours }));
/** When abu last sent a tab input that lets its page open another: a click, a key, a drag or a dialog answer. */
const inputAt = new Map<number, number>();

const letGoOf = (tab: number, session: string) => {
  inputAt.delete(tab); // that input was this hold's: the next holder's tabs aren't judged by it
  (returned[tab] ??= []).includes(session) || returned[tab].push(session);
};

/** The toolbar icon counts the tabs agents hold, in the cursor's cobalt; no badge when they hold none. */
export function badge() {
  void chrome.action.setBadgeText({ text: holds.size ? String(holds.size) : "" }).catch(() => {});
  void chrome.action.setBadgeBackgroundColor({ color: "#4D62CC" }).catch(() => {});
  void chrome.action.setBadgeTextColor?.({ color: "#ffffff" }).catch(() => {});
}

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

export interface OpenParams { url: string; active?: boolean; group?: unknown; new_tab?: boolean; new_window?: boolean; claim?: boolean }

export async function open(session: string, p: OpenParams) {
  const { url } = p;
  if (typeof url !== "string" || !url) fail("bad_request", "tabs.open needs a url");
  if (!allows(url)) fail("blocked_site", "that site is blocked by the site lists, or isn't http(s)");
  const title: string | false = p.group === false ? false : groupTitle(session, p.group);
  if (p.new_tab !== true) {
    const found = await reuse(session, p);
    if (found) return found;
  }
  const errors = netErrors(); // before the tab exists: a refused connection fails fast
  try {
    return await openTab(session, p, title, errors);
  } finally {
    errors.stop();
  }
}

/** The URL as open() compares it: with its #fragment (apps like Gmail route by it), no trailing "/" on the path;
 * URL() already lowercases the scheme and host. null for what isn't a URL. */
export function urlKey(url: string): string | null {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, "")}${u.search}${u.hash}`;
  } catch {
    return null;
  }
}

/**
 * A tab already showing `p.url`, so follow-up work doesn't pile up identical tabs: one this session holds
 * (matched on the URL it shows, or on the URL open() was redirected from, see Hold), else, only when
 * `p.claim` (the user's own tabs are otherwise left alone), one nobody holds (claimed here),
 * skipping tabs this session let go of; never one another session holds. Among several, a held one, then the
 * active one, then the most recently used. A tab on Chrome's error page or one Chrome
 * discarded is reloaded; otherwise it isn't, and the call waits for its load like a new tab.
 * null when there's none (or every claim lost a race).
 */
async function reuse(session: string, p: OpenParams) {
  const { url } = p, unheld = p.claim === true;
  const key = urlKey(url);
  if (!key) return null;
  const mine = (id: number) => holds.get(id)?.session === session;
  const shows = (t: chrome.tabs.Tab) => {
    const now = urlKey(t.pendingUrl || t.url || ""), h = holds.get(t.id!);
    return now === key || (mine(t.id!) && h!.asked === key && h!.landed === now);
  };
  const free = (id: number) => { const h = holds.get(id); return h ? h.session === session : unheld && !returned[id]?.includes(session); };
  const rank = (t: chrome.tabs.Tab) => (mine(t.id!) ? 0 : 2) + (t.active ? 0 : 1);
  const tabs = (await chrome.tabs.query({}))
    .filter((t) => t.id !== undefined && free(t.id) && shows(t))
    .sort((a, b) => rank(a) - rank(b) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  for (const t of tabs) {
    const id = t.id!;
    const errors = netErrors(); // before a reload: a refused connection fails fast
    try {
      // like tabs.claim, this waits for the tab's running action; ownership and the page it shows are decided again
      // once inside (that action may have navigated). The reload and the activation happen in the same step: any
      // later, the tab may have been let go of or taken back.
      const r = await inTab(id, async () => {
        const current = await chrome.tabs.get(id).catch(() => null);
        if (!current || !free(id) || !shows(current)) return null;
        const how = holds.has(id) ? "held" : "claimed";
        const c = await claim(session, id, p.group);
        const now = await chrome.tabs.get(id).catch(() => null);
        const frame = await chrome.webNavigation.getFrame({ tabId: id, frameId: 0 }).catch(() => null);
        if (now?.discarded || now?.status === "unloaded" || frame?.errorOccurred) await reload(id);
        if (p.active) await chrome.tabs.update(id, { active: true }).catch(() => {});
        return { ...c, reused: how };
      }).catch(() => null);
      if (!r) continue;
      const done = await settled(id, 10_000).catch(() => false);
      const t2 = await chrome.tabs.get(id).catch(() => t);
      await landedOn(session, id, url, t2.url || t2.pendingUrl || url);
      const net = errors.of(id);
      return { ...r, url: t2.url || t2.pendingUrl || r.url, title: t2.title ?? r.title, new_window: false, focus_may_move: false,
        ...(done ? {} : { loading: true }), ...(net ? { net_error: net } : {}) };
    } finally {
      errors.stop();
    }
  }
  return null;
}

/** open(url) ended on the page at `at`: when that is another one (a redirect), the hold remembers both. */
async function landedOn(session: string, tab: number, url: string, at: string) {
  const h = holds.get(tab), asked = urlKey(url), landed = urlKey(at);
  if (h?.session !== session || !asked || !landed || asked === landed) return;
  h.asked = asked;
  h.landed = landed;
  await save();
}

/** Reloads the tab and waits (up to 2 s) for the reload to start, so settled() doesn't see the old load. */
async function reload(tab: number) {
  let on: (id: number, c: { status?: string }) => void = () => {};
  const started = new Promise<void>((ok) => {
    on = (id, c) => { if (id === tab && c.status === "loading") ok(); };
    chrome.tabs.onUpdated.addListener(on);
  });
  try {
    await chrome.tabs.reload(tab);
    await Promise.race([started, new Promise((r) => setTimeout(r, 2000))]);
  } finally {
    chrome.tabs.onUpdated.removeListener(on);
  }
}

async function openTab(session: string, p: OpenParams, title: string | false, errors: ReturnType<typeof netErrors>) {
  const { url, active } = p;
  const newWindow = p.new_window === true;
  let tab: chrome.tabs.Tab;
  let createdWindow = false;
  const normal = newWindow ? undefined : await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
  if (normal?.id !== undefined && normal.type === "normal") {
    tab = await chrome.tabs.create({ windowId: normal.id, url, active: Boolean(active) });
  } else {
    // Ask for focus only on request. Window managers may still focus a fallback window.
    const w = await chrome.windows.create({ url, focused: newWindow, type: "normal" });
    tab = w!.tabs![0];
    createdWindow = true;
  }
  holds.set(tab.id!, { session, how: "opened", opened_by: session, group: title });
  await save();
  const group = title === false ? null : await grouped(session, title, tab.id!);
  const done = await settled(tab.id!, 10_000);
  const t = await chrome.tabs.get(tab.id!).catch(() => tab);
  await landedOn(session, tab.id!, url, t.url || t.pendingUrl || url);
  const net = errors.of(tab.id!);
  return { tab: tab.id, url: t.url || t.pendingUrl || url, title: t.title ?? "", new_window: createdWindow, focus_may_move: createdWindow,
    ...(done ? {} : { loading: true }), ...(net ? { net_error: net } : {}), group, untrusted: true };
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

/**
 * Holds the user's tab and puts it in the session's group for `group` (or the default title), unless it is in a
 * group of the user's own, where it stays. With `group: false`, the tab stays where it is, wherever that is.
 * A tab the session already holds stays where it is, unless `group` names another title.
 */
export async function claim(session: string, tab: number, group?: unknown) {
  const t = await getTab(tab);
  const h = holds.get(tab);
  if (h && h.session !== session) fail("held_by_other", "another session holds that tab");
  if (returned[tab]) { returned[tab] = returned[tab].filter((x) => x !== session); if (!returned[tab].length) delete returned[tab]; }
  if (group === false) {
    if (!h) holds.set(tab, { session, how: "claimed", group: false });
    else h.group = false;
    await save();
    return { tab, url: t.url ?? "", title: t.title ?? "", group: await groupOf(tab), untrusted: true };
  }
  const title = groupTitle(session, group);
  const move = !h || (named(group) && h.group !== title);
  if (!h) holds.set(tab, { session, how: "claimed", group: title });
  else if (move) h.group = title;
  await save();
  const g = move ? await grouped(session, title, tab) : await groupOf(tab);
  return { tab, url: t.url ?? "", title: t.title ?? "", group: g, untrusted: true };
}

// --- tab groups: an agent's tabs sit in a group named after its job. abu never ungroups, and never moves a tab
// out of a group of the user's own. ---

const COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] as const;
const named = (group: unknown): group is string => typeof group === "string" && group.trim() !== "";

/** The group's title: what the agent asked for, cut to 30 characters, or the agent's part of the session name
 * ("claude-code-3f9a1c07" → "claude-code"). */
export function groupTitle(session: string, group?: unknown): string {
  if (named(group)) return [...group.trim()].slice(0, 30).join("").trim();
  return session.replace(/-[0-9a-f]{6,}$/, "") || session;
}

/** The tab's group as results report it, or null when it's in none. */
export async function groupOf(tab: number): Promise<Group | null> {
  const t = await chrome.tabs.get(tab).catch(() => null);
  if (!t || t.groupId === undefined || t.groupId < 0) return null;
  const g = await chrome.tabGroups.get(t.groupId).catch(() => null);
  return g ? { title: g.title ?? "", color: g.color } : null;
}

/** Chrome refuses tab edits while the user drags a tab: a few tries over about a second, then undefined. */
async function edit<T>(f: () => Promise<T>): Promise<T | undefined> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 5 || !/cannot be edited|dragging/i.test(String((e as Error)?.message ?? e))) return undefined;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

let groupLock: Promise<unknown> = Promise.resolve();

/** The session's group for this title and window, which abu has now made or joined. */
function remember(key: string, id: number) {
  groups[key] = id;
  if (!ours.includes(id)) ours.push(id);
}

/**
 * Puts the tab in the group titled `title` in the tab's own window (a tab never moves windows): the one this
 * session made, else any group already there with that exact title, else a new one: a random colour, one no other group in that
 * window has when there's one left. A tab in a group of the user's own stays there (that group is returned).
 * Never fails the caller: null when it couldn't (app and popup windows can't hold groups, or Chrome kept refusing).
 */
function grouped(session: string, title: string, tab: number): Promise<Group | null> {
  // one at a time, so two tabs for one new title make one group
  const run = groupLock.then(() => group(session, title, tab)).catch(() => null);
  groupLock = run;
  return run;
}

async function group(session: string, title: string, tab: number): Promise<Group | null> {
  const t = await chrome.tabs.get(tab).catch(() => null);
  if (!t) return null;
  if (t.pinned) return null; // grouping unpins a tab: the user's pinned tab stays pinned, ungrouped
  if (t.groupId >= 0 && !ours.includes(t.groupId)) return groupOf(tab);
  const w = await chrome.windows.get(t.windowId).catch(() => null);
  if (w?.type !== "normal") return null;
  const k = groupKey(session, title, t.windowId);
  const known = groups[k];
  let g = known === undefined ? null : await chrome.tabGroups.get(known).catch(() => null);
  if (!g || g.windowId !== t.windowId) {
    // a group with this title already in the window (an earlier run's, another agent's, the user's): join it
    g = (await chrome.tabGroups.query({ windowId: t.windowId })).find((x) => x.title === title) ?? null;
  }
  // Read again right before each try: while Chrome refused (a drag), the user may have put the tab in a group of
  // their own, pinned it, or moved it to another window. It then stays where they put it.
  const move = (to: Omit<chrome.tabs.GroupOptions, "tabIds">) => edit(async () => {
    const now = await chrome.tabs.get(tab);
    if (now.windowId !== t.windowId || now.pinned || (now.groupId >= 0 && !ours.includes(now.groupId))) throw new Error("the user moved the tab");
    return chrome.tabs.group({ ...to, tabIds: tab });
  });
  if (g) {
    if (t.groupId !== g.id && (await move({ groupId: g.id })) === undefined) return null;
    // only now that the tab is in it: a group abu failed to join may be the user's, and stays theirs
    if (g.id !== known) {
      remember(k, g.id);
      await save();
    }
    return { title: g.title ?? "", color: g.color };
  }
  const id = await move({ createProperties: { windowId: t.windowId } });
  if (id === undefined) return null;
  const used = new Set((await chrome.tabGroups.query({ windowId: t.windowId })).filter((x) => x.id !== id).map((x) => x.color));
  const free = COLORS.filter((c) => !used.has(c));
  const pool = free.length ? free : COLORS;
  const color = pool[Math.floor(Math.random() * pool.length)];
  await edit(() => chrome.tabGroups.update(id, { title, color, collapsed: false }));
  remember(k, id);
  await save();
  return groupOf(tab);
}

export async function release(session: string, tab: number) {
  await held(tab, session);
  holds.delete(tab);
  letGoOf(tab, session);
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
  // the groups stay in the window, with their tabs; abu only forgets they were this session's
  for (const k of Object.keys(groups)) if (k.startsWith(`${session}\n`)) delete groups[k];
  await save();
  return { released: mine };
}

/** The user takes the tab back from the popup, whichever session holds it: after its running action, the
 * debugger lets go and the hold ends. The session hears `tab.released`; the tab is never closed. */
export async function takeBack(tab: number, letGo: (tab: number) => Promise<unknown>) {
  await load(); // the click can be what starts a stopped service worker again
  return inTab(tab, async () => {
    const h = holds.get(tab);
    if (!h) return false;
    await letGo(tab);
    holds.delete(tab);
    letGoOf(tab, h.session);
    // before any await: it goes out ahead of every reply that could show the tab unheld
    emit("tab.released", { tab, by: "user" }, h.session);
    await save();
    return true;
  });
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

/** Chrome's own limit on that: an input lets a page open a tab for 5 s. */
const ACTIVATION_MS = 5_000;
export const sentInput = (tab: number) => void inputAt.set(tab, Date.now());

/** A tab a page opened (target=_blank, window.open, noopener too) goes to the session holding the opener, as
 * `claimed`, when that session's input just reached the opener (decision 0012): usable, but abu didn't open it
 * (a page did, maybe the user's own), so it is never closed. Any other stays the user's: their own click in a
 * tab a session holds, or a page opening a tab by itself.
 * The source comes from webNavigation: `tabs.onCreated`'s `openerTabId` is a tab-strip hint that can name the
 * active tab instead of the one whose page opened the new tab, which would hand the tab to the wrong session. */
async function adopt(tab: number, opener: number, url: string) {
  const ours = Date.now() - (inputAt.get(opener) ?? -Infinity) <= ACTIVATION_MS; // judged as the tab appears
  await load();
  const h = holds.get(opener);
  if (!ours || !h || holds.has(tab)) return;
  const title = h.group === false ? false : (h.group ?? groupTitle(h.session));
  holds.set(tab, { session: h.session, how: "claimed", group: title });
  await save();
  if (title !== false) await grouped(h.session, title, tab); // the opener's group, in the new tab's window (none for a popup window)
  emit("tab.opened", { tab, opener, url, untrusted: true }, h.session);
}

export function watch() {
  chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => adopt(d.tabId, d.sourceTabId, d.url));
  chrome.tabs.onRemoved.addListener(async (tab) => {
    inputAt.delete(tab);
    await load();
    const h = holds.get(tab);
    if (!h && !returned[tab]) return;
    delete returned[tab];
    holds.delete(tab);
    await save();
    if (h) emit("tab.closed", { tab }, h.session);
  });
}
