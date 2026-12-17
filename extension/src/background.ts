/**
 * The service worker: connects to `abu host` and answers its requests (docs/protocol.md).
 */
import { AbuError, fail, wire } from "./errors";
import { answered, setSender } from "./link";
import { getPolicy, setPolicy, type Policy } from "./policy";
import { API, MIN_HOST_API, update, type About } from "./compat";
import * as debug from "./debugger";
import * as events from "./events";
import * as tabs from "./tabs";
import { inTab } from "./queue";
import * as page from "./page";
import * as input from "./input";

const HOST = "dev.auren.abu";
const ACTING = new Set(["tabs.open", "tabs.close", "page.navigate", "files.set", "dialog.answer"]);

type Params = Record<string, any>;
type Handler = (p: Params, session: string) => Promise<unknown>;

/** A page or input method: joins the session's turn on receipt, then runs through the common path (page.withPage). */
const onPage = (f: (tab: number, session: string, p: Params) => Promise<unknown>, acts = false): Handler =>
  (p, s) => {
    debug.enterTurn(s, p.tab);
    return page.withPage(p.tab, s, () => f(p.tab, s, p), acts);
  };

const handlers: Record<string, Handler> = {
  "identity.probe": async (p) => {
    await chrome.storage.local.set({ abuProbe: String(p.nonce) });
    const who = await chrome.identity?.getProfileUserInfo({ accountStatus: "ANY" as chrome.identity.AccountStatus }).catch(() => null);
    return { version: build(), email: who?.email ?? "", api: API };
  },
  "policy.set": async (p) => {
    setPolicy({
      allow: (p.allow ?? []).map(String),
      block: (p.block ?? []).map(String),
      upload_dirs: (p.upload_dirs ?? []).map(String),
      idle_detach: Number(p.idle_detach) || 30,
      cursor: p.cursor !== false,
    } satisfies Policy, Number(p.about?.api) || 0);
    about = p.about && typeof p.about === "object" ? p.about : null;
    conn = "ready";
    return {};
  },
  ping: async () => ({}),
  status: async () => ({
    extension: build(),
    api: API,
    min_host_api: MIN_HOST_API,
    install: await installType(),
    file_access: await chrome.extension.isAllowedFileSchemeAccess(),
    attached: debug.attachedTabs(),
    sessions: tabs.allHolds(),
  }),
  "turn.end": async (p, s) => {
    if (p.keep_cancel !== undefined && typeof p.keep_cancel !== "boolean") fail("bad_request", "keep_cancel must be true or false");
    return debug.turnEnd(s, p.keep_cancel === true);
  },
  // From the host only, once an agent's MCP server has gone. Its requests still running finish first (a claim
  // or open among them would otherwise hold a tab after the cleanup), then its turn ends and every hold goes.
  "session.end": async (_p, s) => {
    await Promise.allSettled([...(running.get(s) ?? [])]);
    for (const { tab } of tabs.heldBy(s)) debug.enterTurn(s, tab);
    await debug.turnEnd(s);
    return tabs.endSession(s, debug.detach);
  },
  "tabs.list": () => tabs.list(),
  "tabs.open": (p, s) => tabs.open(s, { url: p.url, active: p.active, group: p.group, new_tab: p.new_tab, new_window: p.new_window, claim: p.claim }),
  // ownership changes wait for the tab's running action, so it never runs under another session's hold
  "tabs.claim": (p, s) => inTab(p.tab, () => tabs.claim(s, p.tab, p.group)),
  "tabs.release": (p, s) => inTab(p.tab, () => tabs.release(s, p.tab)),
  "tabs.close": (p, s) => inTab(p.tab, () => tabs.close(s, p.tab)),
  "tabs.activate": (p, s) => tabs.activate(s, p.tab),
  "downloads.list": (p) => events.list(p.since),
  "dialog.answer": (p, s) => (debug.enterTurn(s, p.tab), page.answer(p.tab, s, p)),
  "page.navigate": async (p, s) => {
    try {
      return await onPage(page.navigate, true)(p, s);
    } catch (e) {
      // Another extension's frame keeps the debugger out and nothing was sent: the tabs API can still navigate.
      if (e instanceof AbuError && e.code === "extension_frame" && e.applied === undefined) return page.navigateWithoutDebugger(p.tab, s, p);
      throw e;
    }
  },
  "page.snapshot": onPage(page.snapshot),
  "page.inspect": onPage(page.inspect),
  "page.screenshot": onPage(page.screenshot),
  "page.eval": onPage(page.evaluate),
  "page.wait": onPage(page.wait),
  "input.click": onPage(input.click, true),
  "input.type": onPage(input.type, true),
  "input.press": onPage(input.press, true),
  "input.scroll": onPage(input.scroll, true),
  "input.select": onPage(input.select, true),
  "input.hover": onPage(input.hover, true),
  "input.drag": onPage(input.drag, true),
  "files.set": onPage(input.setFiles, true),
};

declare const __ABU_BUILD__: string;
/** This build, as build.mjs stamped it into the code. Not the manifest's version_name: a browser can run an older
 * service worker under a newer manifest, and abu must then say the extension needs reloading. */
function build() {
  return __ABU_BUILD__;
}

/** How this extension was installed (`development` for an unpacked one): needs no permission. */
const installType = () => chrome.management.getSelf().then((i) => i.installType as string, () => "other");

const HOST_ONLY = new Set(["identity.probe", "policy.set", "ping"]);

let port: chrome.runtime.Port | null = null;
/** The link to abu as the popup shows it: `missing` when the browser can't find (or may not start) abu, `stopped`
 * when abu exited; `error` is the browser's own words for the last disconnect. */
let conn: "starting" | "ready" | "missing" | "stopped" = "starting";
let error = "";
/** What the host says about itself in policy.set (docs/protocol.md); kept after a disconnect, for the popup. */
let about: (About & { abu?: string; browser?: string; profile?: string }) | null = null;
let backoff = 1000;
let retry: ReturnType<typeof setTimeout> | undefined;

/** Each session's requests still running, from the moment they arrive (for session.end to wait on). */
const running = new Map<string, Set<Promise<unknown>>>();

function receive(msg: { id: number; method: string; params?: Params; session?: string }) {
  if (answered(msg)) return; // the host's answer to something we asked it
  const work = onMessage(msg);
  const s = msg.session;
  if (typeof s !== "string" || msg.method === "session.end") return;
  if (!running.has(s)) running.set(s, new Set());
  running.get(s)!.add(work);
  work.finally(() => {
    running.get(s)?.delete(work);
    if (running.get(s)?.size === 0) running.delete(s);
  });
}

async function onMessage(msg: { id: number; method: string; params?: Params; session?: string }) {
  backoff = 1000;
  const origin = port; // a reply goes back on the connection the request came from, or nowhere
  const reply = (body: object) => {
    if (origin && port === origin) origin.postMessage({ id: msg.id, ...body });
  };
  const acting = ACTING.has(msg.method) || msg.method.startsWith("input.");
  try {
    const handler = Object.hasOwn(handlers, msg.method) ? handlers[msg.method] : undefined;
    if (!handler) fail("unknown_method", `no method ${msg.method}`);
    if (!HOST_ONLY.has(msg.method)) {
      if (!getPolicy()) fail("not_ready", "the extension hasn't got its policy from the host yet");
      if (typeof msg.session !== "string" || !msg.session) fail("bad_request", "no session");
    }
    await tabs.load();
    reply({ result: await handler!(msg.params ?? {}, msg.session ?? "") });
  } catch (e) {
    if (!(e instanceof AbuError)) console.error("abu:", msg.method, e);
    reply({ error: wire(e, acting) });
  }
}

function connect() {
  if (port) return;
  clearTimeout(retry);
  let p: chrome.runtime.Port;
  try {
    p = chrome.runtime.connectNative(HOST);
  } catch {
    schedule();
    return;
  }
  port = p; // `conn` keeps the last failure until policy.set: a retry that fails again doesn't flash "starting"
  setSender((m) => p.postMessage(m));
  p.onMessage.addListener(receive);
  p.onDisconnect.addListener(() => {
    const why = chrome.runtime.lastError?.message ?? ""; // reading it also keeps Chrome from logging it as unchecked
    if (port === p) {
      conn = /not found|forbidden/i.test(why) ? "missing" : "stopped";
      error = why;
      port = null;
      setSender(null);
      setPolicy(null); // fail closed until a new host sends its policy
    }
    schedule();
  });
}

function schedule() {
  clearTimeout(retry);
  retry = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 60_000);
}

/** The popup's requests (popup.ts), from the popup page only and never the host's methods: it can read the state
 * and take a tab back, nothing that touches a page. */
const popup: Record<string, (m: Params) => Promise<unknown>> = {
  state: async () => {
    await tabs.load();
    const acting = new Set(debug.attachedTabs());
    const sessions = await Promise.all(Object.entries(tabs.allHolds()).map(async ([name, held]) => ({
      name,
      tabs: await Promise.all(held.map(async ({ tab, how }) => {
        const t = await chrome.tabs.get(tab).catch(() => null);
        return { tab, how, title: t?.title ?? "", url: t?.url || t?.pendingUrl || "", acting: acting.has(tab), group: await tabs.groupOf(tab) };
      })),
    })));
    return {
      build: build(), conn, error, about, policy: getPolicy(), sessions,
      install: await installType(), update: update(about, build(), await installType()),
      file_access: await chrome.extension.isAllowedFileSchemeAccess(),
    };
  },
  takeBack: async (m) => ({ taken: await tabs.takeBack(Number(m.tab), debug.detach) }),
  retry: async () => {
    backoff = 1000;
    connect();
    return {};
  },
};

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  const own = sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL("popup.html"));
  const f = own && typeof m?.popup === "string" && Object.hasOwn(popup, m.popup) ? popup[m.popup] : undefined;
  if (!f) return false;
  f(m).then((result) => reply({ result }), (e) => reply({ error: String(e?.message ?? e) }));
  return true;
});

tabs.watch();
debug.watch();
events.watch();
chrome.alarms.create("abu-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
void debug.cleanSlate().finally(connect);
