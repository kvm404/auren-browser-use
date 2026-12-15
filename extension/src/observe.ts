/**
 * What an action did, as text: settle the page, take a snapshot with the session's baseline options, and
 * return it as a line diff against that baseline (or in full). docs/architecture.md, Page model.
 */
import { cdp, generation, onCdpEvent, openDialog } from "./debugger";
import { frameAllowed, frames, inFrame, mainFrame, navigated, sleep } from "./element";
import { fail } from "./errors";
import { allows } from "./policy";
import * as refs from "./refs";
import * as snapshot from "./snapshot";

export interface Observation { kind: "diff" | "full" | "none"; base: number | null; revision: number | null; text: string; settled: boolean }
interface Baseline { opts: snapshot.Options; revision: number; text: string; doc: string; refs: snapshot.Snapshot["refs"] }

export const DEFAULT: snapshot.Options = { interactive: false, max_chars: 20000 };
const baselines = new Map<string, Baseline>();
let revisions = 0;

export const baseline = (session: string, tab: number) => baselines.get(`${session}|${tab}`);

chrome.tabs.onRemoved.addListener((tab) => {
  for (const k of baselines.keys()) if (k.endsWith(`|${tab}`)) baselines.delete(k);
  refs.forget(tab);
});

/** The `observe` parameter of the methods that return what changed: false for a caller that reads for itself. */
export function observes(p: { observe?: unknown }): boolean {
  if (p.observe !== undefined && typeof p.observe !== "boolean") fail("bad_request", "observe must be true or false");
  return p.observe !== false;
}

/** A snapshot that becomes the session's baseline for the tab. */
export async function take(session: string, tab: number, opts: snapshot.Options) {
  const snap = (await snapshot.read(tab, opts)) ?? navigated();
  const b: Baseline = { opts, revision: ++revisions, text: snap.text, doc: snap.doc, refs: snap.refs };
  baselines.set(`${session}|${tab}`, b);
  return { snap, revision: b.revision };
}

export interface Watch { nav: boolean; loaded: boolean; gen: number; fetching: Set<string>; stop: () => void }

/**
 * Follows the tab's top frame from before an action: did a navigation start, did it finish loading. Also
 * which fetch/XHR requests the page started since, and hasn't finished (Network is on only meanwhile).
 */
export async function watch(tab: number): Promise<Watch> {
  const main = (await chrome.debugger.getTargets()).find((t) => t.tabId === tab && t.type === "page")?.id;
  const w: Watch = { nav: false, loaded: false, gen: generation(tab), fetching: new Set(), stop: () => {} };
  const off = onCdpEvent((t, method, p) => {
    if (t !== tab) return;
    if (method === "Page.frameStartedLoading" && p.frameId === main) [w.nav, w.loaded] = [true, false];
    else if (method === "Page.frameStoppedLoading" && p.frameId === main) w.loaded = true;
    else if (method === "Page.frameNavigated" && !p.frame?.parentId && p.type === "BackForwardCacheRestore") [w.nav, w.loaded] = [true, true];
    else if (method === "Network.requestWillBeSent" && (p.type === "Fetch" || p.type === "XHR")) w.fetching.add(p.requestId);
    else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") w.fetching.delete(p.requestId);
  });
  let on = true;
  w.stop = () => {
    if (!on) return;
    on = false;
    off();
    if (generation(tab) === w.gen) void cdp(tab, "Network.disable").catch(() => {});
  };
  // without it the action just doesn't wait for requests; not while a dialog blocks the page (dialog.answer)
  if (!openDialog(tab)) await cdp(tab, "Network.enable").catch(() => {});
  setTimeout(w.stop, 70_000); // in case the action failed before settling (settle stops it otherwise)
  return w;
}

// An element whose attributes keep changing (a JavaScript animation moving it every frame) stops counting
// after its second change, so a page with an endless animation still gets quiet.
const QUIET = `function() {
  return new Promise(resolve => {
    let quiet, cap;
    const seen = new WeakMap();
    // the agent's cursor (cursor.ts) coming in or going is not the page changing
    const ours = n => n.nodeType === 1 && n.hasAttribute('abu-cursor');
    const cursor = r => ours(r.target) || (r.type === 'childList' && [...r.addedNodes, ...r.removedNodes].every(ours));
    const done = settled => { obs.disconnect(); clearTimeout(quiet); clearTimeout(cap); resolve(settled); };
    const obs = new MutationObserver(records => {
      let news = false;
      for (const r of records) {
        if (cursor(r)) continue;
        if (r.type !== 'attributes') { news = true; continue; }
        const n = (seen.get(r.target) || 0) + 1;
        seen.set(r.target, n);
        if (n <= 2) news = true;
      }
      if (news) { clearTimeout(quiet); quiet = setTimeout(() => done(true), 150); }
    });
    obs.observe(document, {subtree: true, childList: true, attributes: true, characterData: true});
    quiet = setTimeout(() => done(true), 150);
    cap = setTimeout(() => done(false), 2000);
  });
}`;

/** At most this long past the first quiet for the fetch/XHR requests the action started to come back. */
const FETCHES_MS = 1500;

/**
 * Waits up to 150 ms for a navigation to start (or expects one), then for its load (10 s), then for 150 ms
 * without DOM changes (at most 2 s). When it's quiet with a fetch/XHR request the action started still out,
 * waits for the requests (FETCHES_MS in all) and for quiet again. A dialog ends the wait, and so does a page the
 * site lists block (nothing runs in it). True when the page got quiet. If the debugger was re-attached meanwhile (its events were lost), the tab's own load state says
 * when it's loaded.
 */
export async function settle(tab: number, w: Watch, expectNav = false): Promise<boolean> {
  const dialog = () => Boolean(openDialog(tab));
  const until = async (cond: () => boolean | Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    for (;;) {
      if (dialog()) return false;
      if (await cond()) return true;
      if (Date.now() >= end) return false;
      await sleep(20);
    }
  };
  const loaded = async () =>
    w.loaded || (generation(tab) !== w.gen && (await chrome.tabs.get(tab).then((t) => t.status === "complete", () => true)));
  try {
    if (!expectNav) await until(() => w.nav, 150);
    if ((w.nav || expectNav) && !(await until(loaded, 10_000))) return false;
    let fetches = 0; // when waiting for requests stops
    for (let i = 0; i < 2 && !dialog(); ) {
      // Capped here too: page timers can be throttled far past the page-side cap.
      const fs = await frames(tab);
      if (!frameAllowed(mainFrame(fs), fs)) return false; // a redirect or a click can land on a blocked site: nothing of ours runs there
      const r = await Promise.race([inFrame(tab, mainFrame(fs), QUIET).catch(() => null), sleep(2500).then(() => false)]);
      if (typeof r === "boolean") {
        const out = () => w.fetching.size > 0 && generation(tab) === w.gen;
        if (!r || dialog() || !out() || (fetches && Date.now() >= fetches)) return r && !dialog();
        fetches ||= Date.now() + FETCHES_MS;
        await until(() => !out(), fetches - Date.now());
        continue; // what came back is shown once the page is quiet again
      }
      i++;
      if (w.nav && !(await until(loaded, 10_000))) return false; // the document went away under us
    }
    return false;
  } catch {
    return false;
  } finally {
    w.stop();
  }
}

/** The observation after an action: a diff against the session's baseline, the full snapshot, or none. */
export async function observe(session: string, tab: number, settled: boolean): Promise<Observation> {
  const k = `${session}|${tab}`;
  const b = baselines.get(k);
  const none = (s = settled): Observation => ({ kind: "none", base: b?.revision ?? null, revision: b?.revision ?? null, text: "", settled: s });
  if (openDialog(tab)) return none(false);
  const url = await chrome.tabs.get(tab).then((t) => t.url ?? "", () => "");
  if (!allows(url)) return none(); // gone, or now on a page that may not be read
  let snap: snapshot.Snapshot | null;
  try {
    snap = await snapshot.read(tab, b?.opts ?? DEFAULT);
  } catch (e: any) {
    if (e?.code === "dialog_open") return none(false);
    if (e?.code === "blocked_site") return none(); // an about:blank page with a blocked origin
    throw e;
  }
  if (!snap) return none(false); // the page kept navigating while it was read
  const next: Baseline = { opts: b?.opts ?? DEFAULT, revision: ++revisions, text: snap.text, doc: snap.doc, refs: snap.refs };
  const full = (): Observation => ({ kind: "full", base: null, revision: next.revision, text: snap.text, settled });
  baselines.set(k, next);
  if (!b || b.doc !== snap.doc) return full();
  const d = lineDiff(b.text.split("\n"), snap.text.split("\n"));
  if (d === null) {
    next.revision = b.revision;
    return none();
  }
  if (d === undefined || d.length >= snap.text.length) return full();
  return { kind: "diff", base: b.revision, revision: next.revision, text: d, settled };
}

/**
 * A unified line diff (hunks with 2 lines of context), null when equal, undefined when too big to compute.
 * Common prefix and suffix are cut first, so the LCS table only covers what changed.
 */
export function lineDiff(a: string[], b: string[], context = 2): string | null | undefined {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf);
  const n = A.length, m = B.length;
  if (!n && !m) return null;
  if (n * m > 2_000_000) return undefined;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops: [string, string][] = a.slice(0, pre).map((l) => [" ", l]);
  for (let i = 0, j = 0; i < n || j < m; ) {
    if (i < n && j < m && A[i] === B[j]) ops.push([" ", A[i++]]), j++;
    else if (i < n && (j === m || L[i + 1][j] >= L[i][j + 1])) ops.push(["-", A[i++]]);
    else ops.push(["+", B[j++]]);
  }
  for (const l of a.slice(a.length - suf)) ops.push([" ", l]);
  const pos: [number, number][] = [];
  let x = 1, y = 1;
  for (const [op] of ops) {
    pos.push([x, y]);
    if (op !== "+") x++;
    if (op !== "-") y++;
  }
  const out: string[] = [];
  for (let k = 0; k < ops.length; ) {
    if (ops[k][0] === " ") {
      k++;
      continue;
    }
    let last = k;
    for (let i = k; i < ops.length && i - last <= 2 * context; i++) if (ops[i][0] !== " ") last = i;
    const start = Math.max(0, k - context), end = Math.min(ops.length, last + context + 1);
    const hunk = ops.slice(start, end);
    out.push(`@@ -${pos[start][0]},${hunk.filter((o) => o[0] !== "+").length} +${pos[start][1]},${hunk.filter((o) => o[0] !== "-").length} @@`);
    for (const [op, line] of hunk) out.push(op + line);
    k = end;
  }
  return out.join("\n");
}
