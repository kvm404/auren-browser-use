/**
 * The page methods and the common path every page and input method takes: the tab's queue, the hold, the
 * site policy, the debugger, and no work while a JavaScript dialog blocks the page.
 */
import { AbuError, acting, fail } from "./errors";
import * as cursor from "./cursor";
import * as debug from "./debugger";
import * as el from "./element";
import { baseline, DEFAULT, observe, observes, settle, take, watch } from "./observe";
import { allows } from "./policy";
import { inTab } from "./queue";
import * as refs from "./refs";
import { read } from "./snapshot";
import * as tabs from "./tabs";

type P = Record<string, any>;

/**
 * Runs page work on a held tab the policy allows, inside its queue, with the debugger attached. `acts`:
 * the work sends input, so the tab is kept rendering (element.live) until its observation is taken.
 */
export function withPage<T>(tab: number, session: string, work: () => Promise<T>, acts = false): Promise<T> {
  return inTab(tab, async () => {
    const t = await tabs.held(tab, session);
    el.checkPage(t.url || t.pendingUrl || "");
    await debug.attach(tab, session);
    if (debug.openDialog(tab)) debug.blocked(tab);
    const stop = acts ? await el.live(tab) : null;
    try {
      return withDialog(tab, await work());
    } finally {
      await stop?.();
      el.release(tab);
    }
  });
}

/** An action's result, with the dialog it opened (if one is open now): answer it with dialog.answer. */
function withDialog<T>(tab: number, r: T): T {
  const dialog = debug.openDialog(tab);
  return dialog && r && typeof r === "object" && "observation" in r ? { ...r, dialog } : r;
}

const page = async (tab: number) => {
  const t = await chrome.tabs.get(tab);
  return { url: t.url ?? "", title: t.title ?? "" };
};

function navAction(p: P): "url" | "back" | "forward" | "reload" {
  const action = p.url !== undefined ? "url" : p.action;
  if (action === "url" ? typeof p.url !== "string" || !p.url : !["back", "forward", "reload"].includes(action)) {
    fail("bad_request", "page.navigate needs a url, or action back, forward or reload");
  }
  if (action === "url" && !allows(p.url)) fail("blocked_site", "that site is blocked by the site lists, or isn't http(s)");
  return action;
}

/** The top document's HTTP status (404, 500, ...), when it came over HTTP; read in abu's world, after the load. */
async function httpStatus(tab: number): Promise<number | null> {
  if (debug.openDialog(tab)) return null;
  const fs = await el.frames(tab), main = el.mainFrame(fs);
  if (!el.frameAllowed(main, fs)) return null; // a redirect can end on a blocked site: nothing is read there
  const s = await el.inFrame(tab, main, "function() { const n = performance.getEntriesByType('navigation')[0]; return n ? n.responseStatus : 0; }").catch(() => 0);
  return typeof s === "number" && s > 0 ? s : null;
}

/** What a navigation's load came to: the network error that put Chrome's error page up, or the HTTP status. */
async function loadOutcome(tab: number, net: string | undefined): Promise<Record<string, unknown>> {
  if (net) return { net_error: net };
  const status = await httpStatus(tab);
  return status === null ? {} : { http_status: status };
}

/** navigate's gate: Chrome's error page (a load that failed, net_error) is left by navigating, so it doesn't block that. */
async function navGate(tab: number, session: string) {
  try {
    await el.gate(tab, session);
  } catch (e) {
    if (!(e instanceof AbuError && e.code === "blocked_site" && el.mainFrame(await el.frames(tab)).url.startsWith("chrome-error://"))) throw e;
  }
}

export function navigate(tab: number, session: string, p: P) {
  const action = navAction(p), look = observes(p);
  return acting(async (sent) => {
    const w = await watch(tab);
    const errors = tabs.netErrors();
    try {
      let expectNav = true;
      let net: string | undefined;
      await navGate(tab, session);
      if (action === "url") {
        sent();
        const r = await el.send(tab, "Page.navigate", { url: p.url });
        expectNav = Boolean(r.loaderId); // none: same-document
        if (r.errorText && r.errorText !== "net::ERR_ABORTED") net = r.errorText;
      } else if (action === "reload") {
        sent();
        await el.send(tab, "Page.reload");
      } else {
        const h = await el.send(tab, "Page.getNavigationHistory");
        const entry = h.entries[h.currentIndex + (action === "back" ? -1 : 1)];
        if (!entry) w.stop(), fail("bad_request", `there's no page to go ${action} to`);
        await navGate(tab, session);
        sent();
        await el.send(tab, "Page.navigateToHistoryEntry", { entryId: entry.id });
      }
      const settled = await settle(tab, w, expectNav);
      const outcome = await loadOutcome(tab, net ?? errors.of(tab));
      return { ...(await page(tab)), ...outcome, observation: look ? await observe(session, tab, settled) : null, untrusted: true };
    } finally {
      errors.stop();
    }
  });
}

/**
 * page.navigate while another extension's frame keeps the debugger out of the page (nothing was sent yet):
 * through the tabs API, which needs no debugger, then waits for the load. No observation: the next snapshot
 * says whether the frame went away with the old page.
 */
export function navigateWithoutDebugger(tab: number, session: string, p: P) {
  const action = navAction(p);
  return inTab(tab, () => acting(async (sent) => {
    const t = await tabs.held(tab, session);
    el.checkPage(t.url || t.pendingUrl || "");
    const errors = tabs.netErrors();
    try {
      sent();
      if (action === "url") await chrome.tabs.update(tab, { url: p.url });
      else if (action === "reload") await chrome.tabs.reload(tab);
      else await (action === "back" ? chrome.tabs.goBack(tab) : chrome.tabs.goForward(tab)).catch(() => fail("bad_request", `there's no page to go ${action} to`, "no"));
      const done = await tabs.settled(tab, 30_000);
      const net = errors.of(tab);
      return { ...(await page(tab)), observation: null, ...(done ? {} : { loading: true }), ...(net ? { net_error: net } : {}), debugger: false, untrusted: true };
    } finally {
      errors.stop();
    }
  }));
}

/** Waits up to 10 s for the tab's navigation to commit and its document to be parsed; false if it didn't. */
async function ready(tab: number): Promise<boolean> {
  const end = Date.now() + 10_000;
  for (;;) {
    const t = await chrome.tabs.get(tab).catch(() => fail("no_tab", "there is no tab with that id (it was closed)"));
    if (!t.pendingUrl) {
      if (t.status === "complete") return true;
      const state = await el.inFrame(tab, el.mainFrame(await el.frames(tab)), "function() { return document.readyState; }").catch((e) => {
        if (e.code === "dialog_open") throw e;
        return "loading";
      });
      if (state !== "loading") return true;
    }
    if (Date.now() >= end) return false;
    await el.sleep(100);
  }
}

/**
 * The page as text, once it's loaded (else `loading: true`). A whole-page snapshot becomes the session's
 * baseline; one scoped to `ref` or filtered by `find` doesn't (its refs work all the same).
 */
export async function snapshot(tab: number, session: string, p: P) {
  const max = p.max_chars ?? DEFAULT.max_chars;
  if (typeof max !== "number" || !(max >= 100)) fail("bad_request", "max_chars must be a number of at least 100");
  if (p.find !== undefined && (typeof p.find !== "string" || !p.find.trim())) fail("bad_request", "find must be some text");
  const opts = { interactive: p.interactive === true, max_chars: Math.floor(max) };
  const loaded = await ready(tab);
  await el.gate(tab, session); // what committed meanwhile may be another site
  const meta = async () => ({ ...(await page(tab)), ...(loaded ? {} : { loading: true }) });
  if (p.ref === undefined && p.find === undefined) {
    const { snap, revision } = await take(session, tab, opts);
    return { ...(await meta()), snapshot: snap.text, revision, refs: snap.refs, truncated: snap.truncated, untrusted: true };
  }
  const scope = p.ref !== undefined ? await el.resolve(tab, p.ref) : undefined;
  const part = { ...opts, find: p.find?.trim(), scope: scope && { frameId: scope.frameId, backendNodeId: scope.backendNodeId } };
  const snap = (await read(tab, part)) ?? el.navigated();
  const out: Record<string, unknown> = { ...(await meta()), snapshot: snap.text, revision: null, refs: snap.refs, truncated: snap.truncated, untrusted: true };
  if (snap.found !== undefined) out.found = snap.found;
  if (snap.more) out.more = true;
  return out;
}

/** Between two reads of a waiting page, at least. */
const POLL_MS = 250;

/**
 * Waits (up to `seconds`, default 10, at most 60) until `text` shows in the page (`gone`: until it doesn't),
 * as a snapshot would show it. `met` says whether it did; the observation is what changed meanwhile. Without
 * `text` it only waits, reading nothing until the time is up.
 */
export async function wait(tab: number, session: string, p: P) {
  const text = p.text ?? undefined;
  if (text !== undefined && (typeof text !== "string" || !text.trim())) fail("bad_request", "text must be some text");
  if (text === undefined && p.gone === true) fail("bad_request", "gone needs text");
  const seconds = p.seconds ?? 10;
  if (typeof seconds !== "number" || !(seconds > 0 && seconds <= 60)) fail("bad_request", "seconds must be a number above 0 and at most 60");
  const look = observes(p);
  const end = Date.now() + seconds * 1000;
  let met = false;
  if (text === undefined) {
    await el.gate(tab, session);
    if ((await el.orDialog(tab, el.sleep(seconds * 1000))) === el.DIALOG) debug.blocked(tab);
    await el.gate(tab, session); // what the page shows now may be another site
    met = true;
  }
  while (text !== undefined) {
    const from = Date.now();
    await el.gate(tab, session);
    const snap = await read(tab, { interactive: false, max_chars: 100, find: text.trim() });
    const seen = (snap?.found ?? 0) > 0;
    // gone needs the whole page looked through: a search that stopped early proves nothing
    if (snap && (p.gone === true ? !seen && !snap.truncated : seen)) met = true;
    if (met) break;
    // A slow page isn't read back to back, and no read is started that would run past the deadline: each takes
    // about as long as the last, and the observation at the end is one more.
    const took = Date.now() - from;
    const next = Math.min(Date.now() + Math.max(POLL_MS, took), end - took * (look ? 2 : 1));
    if (next <= Date.now()) break;
    await el.sleep(next - Date.now());
  }
  return { met, observation: look ? await observe(session, tab, met) : null, untrusted: true };
}

export async function inspect(tab: number, _session: string, p: P) {
  const t = await el.resolve(tab, p.ref);
  const f = await el.facts(tab, t);
  const out: Record<string, unknown> = { role: t.shown, name: t.name, editable: f.editable, search: f.search, untrusted: true };
  if (!f.password && f.value !== null) out.value = f.value;
  const form = await el.formId(tab, t);
  if (form) out.form = form;
  if (!(await el.unchanged(tab, [t.frame]))) el.navigated(); // what was read may be another document's
  return out;
}

function base64(buf: ArrayBuffer): string {
  const u = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * The viewport as an image, one pixel per CSS pixel (so a position on it is the x, y that input takes), at
 * most 4096 px on its long side; `labels` draws the last snapshot's refs on it.
 * The tab is kept drawing meanwhile (element.live), and a capture that takes over 10 s fails rather than hang.
 */
export async function screenshot(tab: number, session: string, p: P) {
  const format = p.format ?? "png";
  if (format !== "png" && format !== "jpeg") fail("bad_request", "format must be png or jpeg");
  const quality = Math.max(0, Math.min(100, Number(p.quality ?? 80)));
  const main = el.mainFrame(await el.gate(tab, session));
  const stop = await el.live(tab);
  let shot: { data: string };
  try {
    shot = await cursor.hiddenDuring(tab, () => el.send(tab, "Page.captureScreenshot", format === "jpeg" ? { format, quality } : { format }, 10_000));
  } catch (e: any) {
    if (e?.code === "timeout") fail("timeout", "the tab didn't draw in 10 s: its window may be hidden or minimized; activate the tab or show its window, then try again");
    throw e;
  } finally {
    await stop();
  }
  // The capture is in device pixels: draw() brings it to the size, in CSS pixels, of what is showing (display
  // scaling, browser zoom, and pinch zoom, which shows only part of the viewport).
  const view = await el.inFrame<[number, number]>(tab, main, "function() { const z = visualViewport.scale; return [innerWidth / z, innerHeight / z]; }");
  await sameDocument(tab, session, main.loaderId);
  const mime = `image/${format}`;
  const bitmap = await createImageBitmap(await (await fetch(`data:${mime};base64,${shot.data}`)).blob());
  try {
    return await draw(tab, session, p, shot.data, mime, bitmap, view, quality);
  } finally {
    bitmap.close();
  }
}

/** The capture is of the page the gate allowed only if no other document came in meanwhile. */
async function sameDocument(tab: number, session: string, doc: string) {
  if (el.mainFrame(await el.gate(tab, session)).loaderId !== doc) el.navigated();
}

async function draw(tab: number, session: string, p: P, data: string, mime: string, bitmap: ImageBitmap, [vw, vh]: [number, number], quality: number) {
  const fit = Math.min(1, 4096 / Math.max(vw, vh)); // image pixels per CSS pixel
  const W = Math.round(vw * fit), H = Math.round(vh * fit);
  const b = p.labels ? baseline(session, tab) : undefined;
  let placedCount = 0;
  const scaled = fit < 1 ? { scale: fit } : {}; // said only when an image pixel isn't a CSS pixel
  if (W === bitmap.width && H === bitmap.height && !p.labels) return { data, mime, width: W, height: H, ...scaled };
  const canvas = new OffscreenCanvas(W, H);
  const g = canvas.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(bitmap, 0, 0, W, H);
  if (b) {
    const k = fit; // element quads are in CSS pixels
    g.font = `bold ${Math.round(11 * k)}px sans-serif`;
    g.lineWidth = Math.max(1, k);
    const overlap = ([x, y, w, h]: number[], [a, b, c, d]: number[]) => !(x + w <= a || a + c <= x || y + h <= b || b + d <= y);
    const boxes: [string, number[]][] = [];
    for (const ref of Object.keys(b.refs)) {
      const r = refs.lookup(tab, ref);
      const q = r && (await el.send(tab, "DOM.getContentQuads", { backendNodeId: r.backendNodeId }).catch(() => null));
      const quad: number[] | undefined = q?.quads?.[0];
      if (!quad) continue;
      const xs = [quad[0], quad[2], quad[4], quad[6]], ys = [quad[1], quad[3], quad[5], quad[7]];
      const box = [Math.min(...xs) * k, Math.min(...ys) * k, (Math.max(...xs) - Math.min(...xs)) * k, (Math.max(...ys) - Math.min(...ys)) * k];
      if (box[0] + box[2] >= 0 && box[1] + box[3] >= 0 && box[0] <= W && box[1] <= H) boxes.push([ref, box]);
    }
    // A label goes where it covers no other label and no other element: beside its box, above it, at the box's
    // right edge; else in the box's own corner.
    const placed: number[][] = [];
    const free = (s: number[], own: number[]) => s[0] >= 0 && s[1] >= 0 && s[0] + s[2] <= W && s[1] + s[3] <= H &&
      !placed.some((l) => overlap(s, l)) && !boxes.some(([, o]) => o !== own && overlap(s, o));
    for (const [ref, box] of boxes) {
      const [x, y, w, h] = box;
      g.strokeStyle = "#d6125a";
      g.strokeRect(x, y, w, h);
      const tw = g.measureText(ref).width + 4 * k, th = 14 * k, mid = y + (h - th) / 2;
      const spots = [[x + w + 2 * k, mid], [x, y - th], [x + w - tw, mid]].map(([a, c]) => [a, c, tw, th]);
      const [lx, ly] = spots.find((s) => free(s, box)) ?? [Math.max(0, Math.min(x, W - tw)), Math.max(0, Math.min(y, H - th))];
      placed.push([lx, ly, tw, th]);
      g.fillStyle = "#d6125a";
      g.fillRect(lx, ly, tw, th);
      g.fillStyle = "#fff";
      g.fillText(ref, lx + 2 * k, ly + th - 3 * k);
    }
    placedCount = placed.length;
  }
  const blob = await canvas.convertToBlob({ type: mime, quality: quality / 100 });
  const out: Record<string, unknown> = { data: base64(await blob.arrayBuffer()), mime, width: W, height: H, ...scaled };
  if (p.labels) {
    out.revision = b?.revision ?? null;
    out.labeled = placedCount;
    if (!b) out.note = "no labels: take a whole-page snapshot of this page first";
  }
  return out;
}

export async function evaluate(tab: number, session: string, p: P) {
  if (typeof p.expression !== "string") fail("bad_request", "page.eval needs an expression");
  const doc = el.mainFrame(await el.gate(tab, session)).loaderId;
  const r = await el.send(tab, "Runtime.evaluate", { expression: p.expression, returnByValue: true, awaitPromise: true });
  await sameDocument(tab, session, doc);
  if (r.exceptionDetails) {
    const detail = String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 500);
    fail("cdp_error", "the expression threw", undefined, { exception: detail, untrusted: true });
  }
  return { value: r.result.value ?? null, untrusted: true };
}

/** Answers outside the queue (work queued behind the dialog is blocked until it's answered), then observes in it. */
export async function answer(tab: number, session: string, p: P) {
  const t = await tabs.held(tab, session);
  el.checkPage(t.url ?? ""); // a dialog of a page that may not be acted on isn't answered either
  if (t.url === "about:blank" && debug.openDialog(tab)) {
    // judged by its origin (maybe its opener's), read browser-side: the dialog blocks the page itself
    const id = (await chrome.debugger.getTargets()).find((x) => x.tabId === tab && x.type === "page")?.id ?? "";
    const main = { id, url: t.url, loaderId: "", origin: await el.inheritedOrigin(tab, id) };
    if (!el.frameAllowed(main, new Map())) fail("blocked_site", "this site is blocked by the site lists");
  }
  const w = await watch(tab);
  try {
    await debug.answerDialog(tab, String(p.dialog), p.accept, p.text);
  } catch (e) {
    w.stop();
    throw e;
  }
  return acting(async (sent) => {
    tabs.sentInput(tab); // answering is input as far as the page goes: what it opens now is the session's
    sent();
    return inTab(tab, async () => {
      await debug.attach(tab, session).catch(() => {}); // a "Leave site?" answered yes: the tab may be gone
      const stop = await el.live(tab);
      try {
        const settled = await settle(tab, w);
        return withDialog(tab, { observation: await observe(session, tab, settled), untrusted: true });
      } finally {
        await stop();
      }
    });
  });
}
