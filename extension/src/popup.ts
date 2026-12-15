/**
 * The toolbar popup: is abu connected, which agents hold which tabs (and take one back), and the rules the host
 * sent. It keeps no state of its own: it asks the service worker (background.ts, `popup` requests) once a
 * second while open, and redraws only when the answer changes. Settings are read-only here: config.toml is
 * the one place they live, and the host reads it.
 */
import type { Policy } from "./policy";
import { updatesItself, type Update } from "./compat";

declare const __ABU_BUILD__: string;

interface Tab { tab: number; how: "opened" | "claimed"; title: string; url: string; acting: boolean; group?: { title: string; color: string } | null }
interface State {
  build: string;
  conn: "starting" | "ready" | "missing" | "stopped";
  error: string;
  about: { abu?: string; build?: string; browser?: string; profile?: string } | null;
  /** Which side needs updating (compat.ts), and how this extension was installed. */
  update: Update;
  install: string;
  policy: Policy | null;
  file_access: boolean;
  sessions: { name: string; tabs: Tab[] }[];
}

type Tone = "ready" | "acting" | "warn" | "off";
type Kid = Node | string | false | null | undefined;

const app = document.getElementById("app")!;
const foot = document.getElementById("foot")!;
const where = document.getElementById("where")!;
const stateEl = document.getElementById("state")!;
const stateWord = document.getElementById("state-word")!;

/** Builds an element. Page text (tab titles) only ever goes in as text, never as markup. */
function h(tag: string, attrs: Record<string, string | boolean | ((e: Event) => void)> = {}, ...kids: Kid[]): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "function") e.addEventListener(k, v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false) e.setAttribute(k, v);
  }
  for (const k of kids) if (k) e.append(k);
  return e;
}

async function ask<T>(popup: string, extra: Record<string, unknown> = {}): Promise<T> {
  const r = await chrome.runtime.sendMessage({ popup, ...extra });
  if (!r || "error" in r) throw new Error(r?.error ?? "the extension didn't answer");
  return r.result as T;
}

/** A command to run in a terminal, with a copy button. */
function command(text: string, label = text): HTMLElement {
  const button = h("button", { type: "button", class: "copy", "aria-label": `Copy ${label}` }, "Copy");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select it";
    }
    setTimeout(() => (button.textContent = "Copy"), 1400);
  });
  return h("div", { class: "cmd" }, h("code", {}, text), button);
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.host : url.split(":")[0] + ":";
  } catch {
    return "";
  }
}

/** The browser's cached icon for the page (no request leaves the browser). */
function favicon(url: string): HTMLElement {
  if (!/^https?:/.test(url)) return h("span", { class: "fav fav-none", "aria-hidden": "true" });
  const src = chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`);
  return h("img", { class: "fav", src, alt: "", width: "16", height: "16" });
}

/** "claude-code-3f9a1c07": the agent, then its instance in quieter type. */
function sessionName(name: string): HTMLElement {
  const m = /^(.*?)-([0-9a-f]{6,})$/.exec(name);
  return m ? h("span", { class: "sname" }, m[1], h("span", { class: "sid" }, m[2])) : h("span", { class: "sname" }, name);
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

function uploads(dirs: string[], short = false): string {
  if (dirs.length === 0) return short ? "no uploads" : "Off";
  if (dirs.length === 1 && dirs[0] === "/") return short ? "uploads from anywhere" : "Any file you can read";
  if (dirs.length === 1 && /(^~|\/)\/?Downloads\/?$/.test(dirs[0])) return short ? "uploads from Downloads" : "Downloads folder";
  const count = plural(dirs.length, "folder");
  return short ? `uploads from ${count}` : count;
}

function sites(p: Policy): string {
  if (p.allow.length) return `Only ${plural(p.allow.length, "site")}`;
  if (p.block.length) return `All except ${p.block.length} blocked`;
  return "All sites";
}

// --- UI state that outlives one redraw (the popup itself lives only while open) ---
let rulesOpen = false;
let confirmReload = 0; // until when the reload button asks to confirm
const busy = new Set<number>(); // tabs being taken back
let last = "";

function setState(word: string, tone: Tone) {
  stateWord.textContent = word;
  stateEl.dataset.tone = tone;
}

function notice(tone: Tone, title: string, body: Kid, ...rest: Kid[]): HTMLElement {
  return h("section", { class: "notice", "data-tone": tone }, h("h2", {}, title), typeof body === "string" ? h("p", {}, body) : body, ...rest);
}

function agents(s: State): HTMLElement {
  const total = s.sessions.reduce((n, x) => n + x.tabs.length, 0);
  if (!total) {
    return h("section", { class: "agents empty" },
      h("p", { class: "lead" }, "No agent is using this browser."),
      h("p", { class: "soft" }, "When one opens or claims a tab, it shows up here, and you can take it back."),
      h("div", { class: "tip" },
        h("p", { class: "tip-head" }, "Connect an agent"),
        command("abu setup agent claude"),
        h("p", { class: "soft small" }, "Also codex, agy, opencode, grok, or all.")));
  }
  return h("section", { class: "agents", "aria-label": "Agents" },
    h("h2", { class: "label" }, "Agents", h("span", { class: "count" }, plural(total, "tab"))),
    ...s.sessions.filter((x) => x.tabs.length).map((x) =>
      h("div", { class: "session" },
        h("p", { class: "shead" }, sessionName(x.name), x.tabs.some((t) => t.acting) && h("span", { class: "acting-word" }, "acting")),
        h("ul", { role: "list" }, ...x.tabs.map((t) => row(t))))));
}

function row(t: Tab): HTMLElement {
  const title = t.title || hostOf(t.url) || "New tab";
  const host = hostOf(t.url);
  const yours = t.how === "claimed";
  return h("li", { class: "tab", "data-acting": t.acting },
    h("button", {
      type: "button", class: "focus", "data-key": `focus-${t.tab}`, "aria-label": `Show ${title}${host ? ` (${host})` : ""}`,
      click: () => void focusTab(t.tab),
    },
      h("span", { class: "fav-wrap" }, favicon(t.url), t.acting && h("span", { class: "pulse", "aria-hidden": "true" })),
      h("span", { class: "text" },
        h("span", { class: "title" }, title),
        h("span", { class: "meta" }, host && h("span", {}, host),
          t.group && h("span", { class: "grp", title: "Tab group" }, h("span", { class: "gdot", "data-color": t.group.color, "aria-hidden": "true" }), t.group.title || "Unnamed group"),
          h("span", { class: "how" }, yours ? "your tab" : "opened by agent")))),
    h("button", {
      type: "button", class: "take", "data-key": `take-${t.tab}`, disabled: busy.has(t.tab),
      title: yours ? "Stop the agent using this tab" : "Keep this tab as yours; the agent stops using it",
      "aria-label": `${yours ? "Take back" : "Take over"} ${title}`,
      click: () => void takeBack(t.tab),
    }, busy.has(t.tab) ? "…" : yours ? "Take back" : "Take over"));
}

function rules(p: Policy): HTMLElement {
  const lists = (label: string, hosts: string[]) =>
    hosts.length ? h("div", { class: "hosts" }, h("span", { class: "soft small" }, label), ...hosts.map((x) => h("code", {}, x))) : null;
  const details = h("details", { class: "rules", open: rulesOpen },
    h("summary", {}, h("span", { class: "label" }, "Rules"), h("span", { class: "sum" }, `${sites(p)} · ${uploads(p.upload_dirs, true)}`)),
    h("dl", {},
      h("dt", {}, "Sites"), h("dd", {}, sites(p)),
      h("dt", {}, "Uploads"), h("dd", {}, uploads(p.upload_dirs)),
      h("dt", {}, "Agent cursor"), h("dd", {}, p.cursor ? "Shown" : "Hidden"),
      h("dt", {}, "Lets go"), h("dd", {}, `after ${p.idle_detach} s idle`)),
    lists("Allowed", p.allow), lists("Blocked", p.block),
    h("div", { class: "change" },
      h("p", { class: "soft small" }, "Set in config.toml. Change them in a terminal; they apply the next time the browser starts abu."),
      command("abu")));
  details.addEventListener("toggle", () => (rulesOpen = (details as HTMLDetailsElement).open));
  return details;
}

function draw(s: State) {
  // An unpacked extension updates when it is reloaded; one from the store updates itself.
  const stale = !updatesItself(s.install) && (s.update === "extension" || __ABU_BUILD__ !== s.build);
  const held = s.sessions.reduce((n, x) => n + x.tabs.length, 0);
  const acting = s.sessions.some((x) => x.tabs.some((t) => t.acting));
  where.textContent = s.about?.browser ? `${s.about.browser}${s.about.profile ? ` · ${s.about.profile}` : ""}` : "Auren Browser Use";

  const parts: Kid[] = [];
  if (s.conn === "missing") {
    setState("Not set up", "off");
    parts.push(notice("off", "abu isn't set up for this browser",
      h("p", {}, "This extension needs the abu program on your computer. ",
        h("a", { href: "https://github.com/kvm404/auren-browser-use#quick-start", target: "_blank", rel: "noreferrer" }, "Get abu"),
        ", then run this in a terminal and come back here."),
      command("abu setup"),
      h("p", { class: "soft small" }, s.error ? `The browser says: ${s.error}` : ""),
      h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-key": "retry", click: retry }, "Try again"))));
  } else if (s.conn === "stopped") {
    setState("Stopped", "off");
    parts.push(notice("off", "abu stopped", s.error ? h("p", {}, "The browser says: ", h("q", {}, s.error)) : "The connection to abu closed.",
      h("p", { class: "soft small" }, "It reconnects by itself. To see what's wrong:"),
      command("abu doctor"),
      h("div", { class: "actions" }, h("button", { type: "button", class: "primary", "data-key": "retry", click: retry }, "Try again"))));
  } else if (s.conn === "starting") {
    setState("Connecting", "off");
    parts.push(notice("off", "Connecting to abu…", "This takes a moment after the browser starts."));
  } else if (acting) {
    setState("Working", "acting");
  } else {
    setState("Ready", "ready");
  }

  if (stale) {
    const asking = Date.now() < confirmReload && held > 0;
    if (s.conn === "ready") setState("Update", "warn");
    parts.push(notice("warn", "Reload to finish updating",
      "abu was updated, but this browser still runs the old extension.",
      held > 0 && h("p", { class: "soft small" }, `Reloading lets go of ${plural(held, "tab")} agents are using.`),
      h("div", { class: "actions" },
        h("button", { type: "button", class: asking ? "primary danger" : "primary", "data-key": "reload", click: () => reload(held) },
          asking ? "Reload and stop agents" : "Reload extension"))));
  }

  if (s.update === "extension" && updatesItself(s.install)) {
    if (s.conn === "ready") setState("Update", "warn");
    parts.push(notice("warn", "This abu needs a newer extension",
      "Your browser updates extensions by itself. To do it now, open chrome://extensions, turn on Developer mode and click Update."));
  }
  if (s.update === "abu") {
    if (s.conn === "ready") setState("Update", "warn");
    parts.push(notice("warn", "This extension needs a newer abu", "Update abu on this computer, then restart this browser so it starts the new one."));
  }

  if (s.conn === "ready" && s.policy && s.policy.upload_dirs.length && !s.file_access) {
    parts.push(notice("warn", "Uploads need file access",
      "Turn on “Allow access to file URLs” for this extension so agents can attach files.",
      h("div", { class: "actions" }, h("button", { type: "button", "data-key": "files", click: openDetails }, "Open extension settings"))));
  }

  if (s.conn === "ready") parts.push(agents(s));
  if (s.policy) parts.push(rules(s.policy));

  const focused = (document.activeElement as HTMLElement | null)?.dataset?.key;
  app.replaceChildren(...parts.filter((x): x is Node => !!x && typeof x !== "string"));
  foot.replaceChildren(h("span", { class: "build", title: "Extension build" }, s.build.replace(" build ", " · ")));
  if (s.about?.abu) foot.append(h("span", { class: "build" }, `abu ${s.about.abu}`));
  if (focused) (app.querySelector(`[data-key="${focused}"]`) as HTMLElement | null)?.focus();
}

function failed(why: string) {
  setState("No answer", "off");
  where.textContent = "Auren Browser Use";
  app.replaceChildren(notice("warn", "The extension isn't answering", `${why}. Reload it to start it again.`,
    h("div", { class: "actions" }, h("button", { type: "button", class: "primary", click: () => chrome.runtime.reload() }, "Reload extension"))));
  foot.replaceChildren(h("span", { class: "build" }, __ABU_BUILD__.replace(" build ", " · ")));
}

async function refresh() {
  try {
    const s = await ask<State>("state");
    const key = JSON.stringify(s) + `|${rulesOpen}|${confirmReload > Date.now()}|${[...busy]}`;
    if (key !== last) {
      last = key;
      draw(s);
    }
  } catch (e) {
    last = "";
    failed(String((e as Error).message ?? e));
  }
}

async function focusTab(tab: number) {
  const t = await chrome.tabs.update(tab, { active: true }).catch(() => undefined);
  if (t?.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
  window.close();
}

async function takeBack(tab: number) {
  busy.add(tab);
  void refresh();
  try {
    await ask("takeBack", { tab });
  } finally {
    busy.delete(tab);
    void refresh();
  }
}

function reload(held: number) {
  if (held > 0 && Date.now() >= confirmReload) {
    confirmReload = Date.now() + 4000; // the next click within 4 s confirms
    setTimeout(() => void refresh(), 4100);
    void refresh();
    return;
  }
  chrome.runtime.reload();
}

async function retry() {
  await ask("retry").catch(() => {});
  setTimeout(() => void refresh(), 400);
}

function openDetails() {
  void chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  window.close();
}

void refresh();
setInterval(() => void refresh(), 1000);
