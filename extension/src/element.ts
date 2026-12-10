/**
 * Elements behind refs: resolving a ref (stale checks, frame policy), calling into the page in an isolated
 * world (page code can't see or touch it), aiming a click, and the `expect` guards.
 */
import { fail } from "./errors";
import { afterDialog, blocked, cdp, generation, openDialog } from "./debugger";
import { allows } from "./policy";
import * as refs from "./refs";
import { sessionOf } from "./tabs";

export const DIALOG = Symbol("dialog");

/** Resolves with the promise, or with DIALOG as soon as a JavaScript dialog is open in the tab. */
export function orDialog<T>(tab: number, p: Promise<T>): Promise<T | typeof DIALOG> {
  return new Promise((resolve, reject) => {
    const check = () => openDialog(tab) && (clearInterval(iv), resolve(DIALOG));
    const iv = setInterval(check, 25);
    check();
    p.then((v) => (clearInterval(iv), resolve(v)), (e) => (clearInterval(iv), reject(e)));
  });
}

/**
 * A CDP command that gives up with dialog_open when a dialog blocks the page (the renderer would hang): not
 * sent at all while one is open, and given up on as soon as one opens.
 */
export async function send<T = any>(tab: number, method: string, params: object = {}, ms?: number): Promise<T> {
  if (openDialog(tab)) blocked(tab);
  const r = await orDialog(tab, cdp<T>(tab, method, params, ms));
  if (r === DIALOG) blocked(tab);
  return r as T;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Keeps the tab rendering at full rate while an action runs. Chrome throttles a background tab's frames to
 * about one a second, so wheel scrolls and frame-driven page updates would land seconds late; a screencast
 * (tiny, almost never sending a frame) makes the tab render like a visible one. Returns the stop.
 */
export async function live(tab: number): Promise<() => Promise<void>> {
  const params = { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 1000 };
  const on = await cdp(tab, "Page.startScreencast", params).then(() => true, () => false); // browser-side: never blocked by a dialog
  return () => (on ? cdp(tab, "Page.stopScreencast").then(() => {}, () => {}) : Promise.resolve());
}

export interface Frame { id: string; parentId?: string; url: string; loaderId: string; origin: string }

/** The tab's same-process frames (cross-site frames run elsewhere and aren't listed). */
export async function frames(tab: number): Promise<Map<string, Frame>> {
  const out = new Map<string, Frame>();
  const walk = (t: any) => {
    const f = t.frame;
    out.set(f.id, { id: f.id, parentId: f.parentId, url: f.url + (f.urlFragment ?? ""), loaderId: f.loaderId, origin: f.securityOrigin });
    for (const c of t.childFrames ?? []) walk(c);
  };
  walk((await send(tab, "Page.getFrameTree")).frameTree);
  for (const f of out.values()) if (f.url.startsWith("about:")) f.origin = await inheritedOrigin(tab, f.id);
  return out;
}

/**
 * The origin an about:blank or about:srcdoc document has (its creator's), which the frame tree doesn't give
 * ("://"). The frame's storage key does, browser-side (so even while a dialog blocks the page). "null" when
 * the origin is opaque, "" when it can't be told (judged as not allowed).
 */
export async function inheritedOrigin(tab: number, frameId: string): Promise<string> {
  try {
    return new URL((await cdp(tab, "Storage.getStorageKeyForFrame", { frameId })).storageKey).origin;
  } catch (e: any) {
    return /opaque origin/.test(e?.data?.detail ?? "") ? "null" : "";
  }
}

export const mainFrame = (fs: Map<string, Frame>) => [...fs.values()].find((f) => !f.parentId)!;

/** Whether every frame read from still shows the document it showed (none navigated meanwhile). */
export async function unchanged(tab: number, read: Iterable<Frame>): Promise<boolean> {
  const now = await frames(tab);
  return [...read].every((f) => now.get(f.id)?.loaderId === f.loaderId);
}

export const navigated = (): never => fail("timeout", "the page navigated while abu was reading it: try again", "no");

/**
 * Site policy for a frame. An about:blank or about:srcdoc document (a popup or frame its creator fills) is
 * judged by the origin it inherited (frames() reads it), like a page at that origin; only an opaque origin
 * falls back to its parent's verdict, or for a top-level page to about:blank's.
 */
export function frameAllowed(f: Frame, fs: Map<string, Frame>): boolean {
  if (!f.url.startsWith("about:")) return allows(f.url);
  if (f.origin !== "null") return allows(f.origin);
  if (f.parentId && fs.has(f.parentId)) return frameAllowed(fs.get(f.parentId)!, fs);
  return allows(f.url);
}

/** One isolated world per frame: the one made for its current document in the current attachment. */
const worlds = new Map<string, { gen: number; loaderId: string; ctx: number }>();

async function world(tab: number, frameId: string, loaderId: string, fresh = false): Promise<number> {
  const k = `${tab}|${frameId}`;
  const w = worlds.get(k);
  if (!fresh && w && w.gen === generation(tab) && w.loaderId === loaderId) return w.ctx;
  const r = await send(tab, "Page.createIsolatedWorld", { frameId, worldName: "abu" });
  if (worlds.size > 500) worlds.clear();
  worlds.set(k, { gen: generation(tab), loaderId, ctx: r.executionContextId });
  return r.executionContextId;
}

/** Frees what page work left in the page (object handles); also forgets a closed tab's worlds. */
export function release(tab: number) {
  if (openDialog(tab)) return; // the renderer is blocked: the next page work frees them
  void cdp(tab, "Runtime.releaseObjectGroup", { objectGroup: "abu" }, 5_000).catch(() => {});
}
chrome.tabs.onRemoved.addListener((tab) => {
  for (const k of worlds.keys()) if (k.startsWith(`${tab}|`)) worlds.delete(k);
});

/** The page itself may be acted on: http, https or about:blank, and allowed by the site lists. */
export function checkPage(url: string) {
  if (url !== "about:blank" && !/^https?:\/\//i.test(url)) fail("unsupported_page", "this page can't be acted on: only http, https and about:blank pages can");
  if (!allows(url)) fail("blocked_site", "this site is blocked by the site lists");
}

/** Shared helpers for code run in the page's isolated world. */
const LIB = String.raw`
const TEXT_TYPES = ['text', 'search', 'email', 'password', 'number', 'tel', 'url'];
const plain = el => el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && TEXT_TYPES.includes(el.type));
const rich = el => !['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && (el.isContentEditable || el.getAttribute('role') === 'textbox');
const takes = n => plain(n) || n.isContentEditable;
const deepActive = () => { let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; return a; };
const within = (el, n) => { for (; n; n = n.parentNode || n.host) if (n === el) return true; return false; };
// The control that really takes the text: the field itself, or the input or editable part inside a wrapper.
const box = el => {
  if (!el || plain(el) || el.isContentEditable || !rich(el)) return el;
  const a = deepActive();
  if (a && within(el, a) && takes(a)) return a;
  return [...el.querySelectorAll('input, textarea, [contenteditable]:not([contenteditable=false])')].find(takes) || el;
};
// Date, time, colour and range inputs: their value is set whole (input.type), and read like a text field's.
const VALUED = ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'];
const valued = el => el.tagName === 'INPUT' && VALUED.includes(el.type);
const read = el => plain(el) || valued(el) ? el.value : el.isContentEditable ? el.innerText : null;
const canon = s => String(s).replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/[\u2018\u2019\u201a\u201b]/g, "'")
  .replace(/[\u201c\u201d\u201e\u201f]/g, '"').replace(/[^\S\n]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
const TEXT_FIELDS = 'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox])'
  + ':not([type=radio]):not([type=file]):not([type=image]):not([type=range]):not([type=color]), textarea, '
  + '[contenteditable]:not([contenteditable=false]), [role=textbox]';
// A text field a person could type into: a disabled, inert or hidden one is no candidate for the message.
const typable = f => !f.matches(':disabled') && !f.closest('[inert]') && f.checkVisibility({visibilityProperty: true});
const fields = n => { const all = [...n.querySelectorAll(TEXT_FIELDS)].filter(typable); return all.filter(f => !all.some(g => g !== f && g.contains(f))); };
const formAround = el => el.form || el.closest('form');
// The form or composer box an element belongs to (Auren's same_box), only when it holds exactly one text
// field: a form with several can't say which one its button sends. Its form (a rich textbox or a div button
// in a form too, not only form controls); else for a text field the largest box around it with no other text
// field, and for anything else that field's box when the nearest box around it that holds a text field holds
// exactly one (and that one has no form).
const formOf = el => {
  const form = formAround(el);
  if (form) return fields(form).length === 1 ? form : null;
  let field = el.matches(TEXT_FIELDS) ? el : null;
  if (!field) {
    let p = el.parentElement;
    while (p && !fields(p).length) p = p.parentElement;
    const fs = p ? fields(p) : [];
    if (fs.length !== 1 || formAround(fs[0])) return null;
    field = fs[0];
  }
  let b = field;
  for (let p = field.parentElement; p && fields(p).length === 1; p = p.parentElement) b = p;
  return b;
};
// The guarded field must be that one text field itself: in a form or box whose only field showing is another,
// the button sends the other one's text.
const isTheField = field => {
  const b = formOf(field);
  if (!b) return false;
  const only = fields(b)[0] || b; // (none inside: the box is the field)
  return typable(only) && within(only, box(field));
};
`;

const fn = (body: string) => `function(...args) {${LIB}\nreturn (${body}).apply(this, args); }`;

export interface Target extends refs.Ref { frame: Frame }

/** Calls `body` (a function source) on the element in the isolated world; by value unless `byValue` is false. */
export async function callOn<T = any>(tab: number, t: Target, body: string, args: unknown[] = [], byValue = true): Promise<T> {
  let obj: any;
  for (const fresh of [false, true]) {
    const ctx = await world(tab, t.frameId, t.loaderId, fresh);
    obj = await send(tab, "DOM.resolveNode", { backendNodeId: t.backendNodeId, executionContextId: ctx, objectGroup: "abu" }).catch((e) => e);
    if (!(obj instanceof Error)) break;
    if ((obj as any).code === "dialog_open") throw obj;
  }
  if (obj instanceof Error) fail("stale_ref", "the element is no longer on the page: take a new snapshot");
  const r = await send(tab, "Runtime.callFunctionOn", {
    objectId: obj.object.objectId,
    functionDeclaration: fn(body),
    arguments: args.map((a: any) => (a && typeof a === "object" && "objectId" in a ? { objectId: a.objectId } : { value: a })),
    returnByValue: byValue,
    awaitPromise: true,
  });
  if (r.exceptionDetails) fail("cdp_error", "a page script of abu failed", undefined, { detail: String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 300), untrusted: true });
  return byValue ? r.result.value : r.result;
}

/** Evaluates `body` (a function source, called with no arguments) in a frame's isolated world; by value unless `byValue` is false. */
export async function inFrame<T = any>(tab: number, f: Frame, body: string, byValue = true): Promise<T> {
  for (const fresh of [false, true]) {
    const contextId = await world(tab, f.id, f.loaderId, fresh);
    const r = await send(tab, "Runtime.evaluate", { expression: `(${fn(body)})()`, contextId, returnByValue: byValue, awaitPromise: true, objectGroup: "abu" }).catch((e) => e);
    if (r instanceof Error) {
      if (fresh || (r as any).code === "dialog_open") throw r;
      continue;
    }
    if (r.exceptionDetails) fail("cdp_error", "a page script of abu failed");
    return byValue ? r.result.value : r.result;
  }
  throw new Error("unreachable");
}

const stale = (): never => fail("stale_ref", "the element is no longer on the page: take a new snapshot");

/**
 * Per tab, while an action without `expect` runs (retargeting): the refs resolve() moved to the element that
 * replaced theirs, old -> new. A tab runs one action at a time (queue.ts), so one map per tab is enough.
 */
const moves = new Map<number, Map<string, string>>();

/**
 * Runs an action that may follow a re-render: with `allowed` (the call has no `expect`), a ref whose element
 * is gone resolves to the one element of its frame that now has the same role and name, and the result says
 * `retargeted: true` with the new ref under the param that held the old one (`ref`, `to`).
 */
export async function retargeting<T>(tab: number, allowed: boolean, p: Record<string, unknown>, work: () => Promise<T>): Promise<T> {
  if (!allowed) return work();
  const moved = new Map<string, string>();
  moves.set(tab, moved);
  try {
    const r = await work();
    if (!moved.size || !r || typeof r !== "object") return r;
    const out: Record<string, unknown> = { ...r, retargeted: true };
    for (const k of ["ref", "to"]) if (typeof p[k] === "string" && moved.has(p[k] as string)) out[k] = moved.get(p[k] as string);
    return out as T;
  } finally {
    moves.delete(tab);
  }
}

/** The ref's element, if it is still the one the snapshot showed: same document, same role and name. */
export async function resolve(tab: number, ref: unknown, fs?: Map<string, Frame>, follow = true): Promise<Target> {
  if (typeof ref !== "string" || !ref) fail("bad_request", "ref must be a ref from a snapshot, like e12");
  const r = refs.lookup(tab, ref as string) ?? stale();
  fs ??= await frames(tab);
  const f = fs.get(r.frameId);
  if (!f || f.loaderId !== r.loaderId) stale();
  if (!frameAllowed(f!, fs)) fail("blocked_site", "the element's frame is blocked by the site lists");
  const ax = await send(tab, "Accessibility.getPartialAXTree", { backendNodeId: r.backendNodeId, fetchRelatives: false }).catch((e) => {
    if (e.code === "dialog_open") throw e;
    return null;
  });
  const n = ax?.nodes?.find((x: any) => x.backendDOMNodeId === r.backendNodeId);
  // gone: not in the page's tree any more, or kept alive by the page but out of its document
  if (follow && moves.has(tab) && (!n || (n.ignored && !(await callOn(tab, { ...r, frame: f! }, "function() { return this.isConnected; }").catch((e) => {
    if (e.code === "dialog_open") throw e;
    return false;
  }))))) {
    return resolve(tab, await rebind(tab, r, f!), fs, false);
  }
  if (!n || (n.role?.value ?? "") !== r.role || (await shownName(tab, r, n)) !== r.name) stale();
  return { ...r, frame: f! };
}

/**
 * The ref for the element that replaced a gone one: the only element in the same document whose role and
 * accessible name are the ref's (one named by its text is never rebound). None or several: stale_ref.
 */
async function rebind(tab: number, r: refs.Ref, f: Frame): Promise<string> {
  if (!r.name || refs.TEXT_NAMED.has(r.shown)) stale();
  const doc = await inFrame(tab, f, "function() { return document; }", false);
  const q = await send(tab, "Accessibility.queryAXTree", { objectId: doc.objectId, accessibleName: r.name, role: r.role }).catch((e) => {
    if (e.code === "dialog_open") throw e;
    return null;
  });
  const found = new Set<number>((q?.nodes ?? []).filter((x: any) => !x.ignored && x.backendDOMNodeId).map((x: any) => x.backendDOMNodeId));
  found.delete(r.backendNodeId);
  if (found.size !== 1) stale();
  const m = await refs.minter(tab);
  const ref = m.ref(f.id, f.loaderId, [...found][0], r.role, r.name, r.shown);
  await m.save();
  moves.get(tab)!.set(r.ref, ref);
  return ref;
}

/** The name a snapshot shows for a node: its accessible name, or for a nameless clickable (draggable, focusable) its text. */
export async function shownName(tab: number, r: { backendNodeId: number; shown: string }, node: any): Promise<string> {
  const name = String(node.name?.value ?? "");
  if (name || !refs.TEXT_NAMED.has(r.shown)) return name;
  const q = await send(tab, "Accessibility.queryAXTree", { backendNodeId: r.backendNodeId, role: "StaticText" }).catch((e) => {
    if (e.code === "dialog_open") throw e;
    return null;
  });
  return refs.joinText((q?.nodes ?? []).map((x: any) => String(x.name?.value ?? "")));
}

/**
 * The gate every dispatch passes right before it goes out: the session still holds the tab, no dialog
 * blocks it, the committed top document and the target's frame are ones the policy allows, and the target
 * is still in the document its ref came from. Returns the frames it read.
 */
export async function gate(tab: number, session: string, t?: Target | null): Promise<Map<string, Frame>> {
  if (sessionOf(tab) !== session) fail("not_held", "this session doesn't hold that tab any more");
  if (openDialog(tab)) blocked(tab);
  checkPage(await chrome.tabs.get(tab).then((x) => x.url ?? "", () => fail("no_tab", "there is no tab with that id (it was closed)")));
  const fs = await frames(tab);
  if (!frameAllowed(mainFrame(fs), fs)) fail("blocked_site", "this site is blocked by the site lists");
  if (t?.ref) {
    const f = fs.get(t.frameId);
    if (!f || f.loaderId !== t.loaderId) stale();
    if (!frameAllowed(f!, fs)) fail("blocked_site", "the element's frame is blocked by the site lists");
  }
  return fs;
}

/** A frame owner element's frame, which must be a same-process frame the policy allows (else refused). */
export async function checkOwnedFrame(tab: number, fs: Map<string, Frame>, owner: { objectId?: string; backendNodeId?: number }): Promise<Frame> {
  const n = (await send(tab, "DOM.describeNode", owner)).node;
  const f = n.frameId ? fs.get(n.frameId) : undefined;
  if (!f) fail("unsupported_page", "that is inside a cross-site frame, which abu can't check or act in");
  if (!frameAllowed(f!, fs)) fail("blocked_site", "that frame is blocked by the site lists");
  return f!;
}

/** For keys without a ref: the frame holding the focus (through shadow roots and frames) must be allowed. */
export async function checkFocusedFrame(tab: number, fs: Map<string, Frame>) {
  const r = await inFrame(tab, mainFrame(fs), `function() {
    for (let doc = document; ;) {
      let a = doc.activeElement;
      while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
      if (!a || (a.tagName !== 'IFRAME' && a.tagName !== 'FRAME')) return null;
      let inner = null;
      try { inner = a.contentDocument; } catch (e) {}
      if (!inner) return a;
      doc = inner;
    }
  }`, false);
  // null: the focus is in the top document or a frame of the same origin (checked with it)
  if (r?.objectId) await checkOwnedFrame(tab, fs, { objectId: r.objectId });
}

/** The frame a real pointer at a viewport point lands in; refused when it's cross-site or blocked. */
export async function frameAt(tab: number, fs: Map<string, Frame>, x: number, y: number) {
  const vp = (await send(tab, "Page.getLayoutMetrics")).cssVisualViewport;
  const hit = await send(tab, "DOM.getNodeForLocation", { x: Math.round(x + vp.pageX), y: Math.round(y + vp.pageY), includeUserAgentShadowDOM: false })
    .catch((e) => (e.code === "dialog_open" ? Promise.reject(e) : fail("not_hit", "there's nothing at that point", "no")));
  const f = fs.get(hit.frameId) ?? fail("unsupported_page", "that point is in a frame abu can't check or act in");
  if (!frameAllowed(f, fs)) fail("blocked_site", "the frame at that point is blocked by the site lists");
  const n = (await send(tab, "DOM.describeNode", { backendNodeId: hit.backendNodeId })).node;
  if (n.nodeName === "IFRAME" || n.nodeName === "FRAME") await checkOwnedFrame(tab, fs, { backendNodeId: hit.backendNodeId });
  return { frame: f, backendNodeId: hit.backendNodeId as number };
}

// Arms the guards in the page, in the same call that checks them: the target's name-bearing state (and the
// guarded field's value) is fingerprinted, and every trusted event of \`types\` is stopped before the page
// sees it when the fingerprint, URL, value or same-form fact no longer holds, or (mouse) when it lands
// outside the target, or (keys, text) when \`focus\` is set and it isn't aimed inside the target.
const ARM = String.raw`function(field, g) {
  const el = this, SEP = String.fromCharCode(1);
  const ATTRS = ['aria-label', 'aria-labelledby', 'title', 'alt', 'placeholder', 'type', 'role', 'value', 'name', 'hidden', 'aria-hidden', 'disabled'];
  const labelled = n => [...(n.labels || [])].map(l => l.textContent).join(SEP) + SEP + (n.getAttribute('aria-labelledby') || '').split(/\s+/)
    .map(id => { const x = id && n.getRootNode().getElementById && n.getRootNode().getElementById(id); return x ? x.textContent : ''; }).join(SEP);
  const editable = n => plain(n) || n.isContentEditable || n.tagName === 'SELECT';
  const fp = (n, content) => [n.isConnected, ...ATTRS.map(a => n.getAttribute(a)), labelled(n),
    content ? n.textContent + SEP + (n.tagName === 'INPUT' ? n.value : '') : ''].join(SEP);
  const print = () => fp(el, !editable(el)) + (field && field !== el ? SEP + fp(field, false) : '');
  const valueOk = () => {
    if (!field || g.value == null || (g.typing && field === el)) return true;
    const b = box(field), v = b ? read(b) : null;
    return v !== null && (plain(b) ? v === g.value : canon(v) === canon(g.value));
  };
  const formOk = () => !g.sameForm || (isTheField(field) && formOf(el) === formOf(field));
  const urlOk = () => g.url == null || location.href === g.url; // (CDP drops null keys: == null)
  // The tab's title is the page's own (or its address, when it has none): the extension checks it against the
  // expected one, and from here on the page's title must stay what it is now.
  const title0 = g.title ? document.title : null;
  const titleOk = () => title0 === null || document.title === title0;
  if (!urlOk()) return {guard: 'url'};
  if (!valueOk()) return {guard: 'value'};
  if (!formOk()) return {guard: 'same_form'};
  const f0 = print();
  const holds = () => print() === f0 && urlOk() && titleOk() && valueOk() && formOk();
  const st = {down: false, up: false, click: false, touched: false, keys: 0, blocked: 0, changed: false, missed: 0, stray: 0, cut: [], holds};
  const MOUSE = /^(pointer|mouse|click|auxclick|dblclick|contextmenu|wheel)/;
  // A listener on window doesn't see into closed shadow roots, so the window one asks the innermost closed
  // root (abu holds it) what the pointer is over or where the focus is, and stops a stray event before any
  // page handler gets it. Each closed root gets a listener too: level i sees the host of the next closed
  // root down (the innermost sees the element), and the innermost counts what reaches the element.
  const roots = [];
  for (let r = el.getRootNode(); r instanceof ShadowRoot; r = r.host.getRootNode()) if (r.mode !== 'open') roots.unshift(r);
  const reaches = e => {
    const inner = roots[roots.length - 1];
    if (MOUSE.test(e.type)) { const h = inner.elementFromPoint(e.clientX, e.clientY); return !!h && within(el, h); }
    if (!g.focus) return true;
    let a = inner.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    const b = box(el);
    return !!a && (within(el, a) || (!!b && within(b, a)));
  };
  const on = (e, i) => {
    // detail 0: a click the browser made itself (Enter submitting a form): the key that caused it was checked
    if (!e.isTrusted || (e.type === 'click' && e.detail === 0)) return;
    const swallow = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    // A key release is never judged or counted (a send clears the box before it). It is only stopped when its
    // press was, so a composer that sends on release doesn't get it.
    if (e.type === 'keyup') { if (st.cut.includes(e.code)) swallow(); return; }
    const stop = () => { swallow(); st.blocked++; if (e.type === 'keydown') st.cut.push(e.code); };
    if (!holds()) { st.changed = true; return stop(); }
    if (i === 0 && roots.length && !reaches(e)) { st[MOUSE.test(e.type) ? 'missed' : 'stray']++; return stop(); }
    const path = e.composedPath(), inner = i === roots.length, anchor = inner ? el : roots[i].host;
    if (MOUSE.test(e.type)) {
      if (!path.includes(anchor)) { st.missed++; return stop(); }
      if (!inner) return;
      st.touched = true;
      if (e.type === 'mousedown') st.down = true;
      else if (e.type === 'mouseup') st.up = true;
      else if (e.type === 'click' || e.type === 'auxclick') st.click = true;
    } else {
      const b = box(el);
      if (g.focus && !path.includes(anchor) && !(inner && b && path.includes(b))) { st.stray++; return stop(); }
      if (inner) st.keys++;
    }
  };
  const offs = [window, ...roots].map((t, i) => {
    const h = e => on(e, i);
    g.types.forEach(type => t.addEventListener(type, h, {capture: true, passive: false}));
    return () => g.types.forEach(type => t.removeEventListener(type, h, {capture: true}));
  });
  const arms = globalThis.__abuArms || (globalThis.__abuArms = {});
  const token = Math.random().toString(36).slice(2);
  st.off = () => { clearTimeout(timer); offs.forEach(off => off()); delete arms[token]; };
  const timer = setTimeout(st.off, 120000);
  arms[token] = st;
  return {token};
}`;

/**
 * `touched`: some pointer event did reach the target (a pointerdown counts, even when it stops the mousedown).
 * `missed`: pointer events stopped for landing elsewhere; `stray`: keys and text stopped for it. Kept apart:
 * `input.type` goes on after a focusing click that missed, and only its keys say whether the text landed.
 * `cut`: the keys (DOM codes) whose key-down was stopped, so never reached the page.
 */
export interface Delivery { down: boolean; up: boolean; click: boolean; touched: boolean; keys: number; blocked: number; changed: boolean; missed: number; stray: number; cut: string[] }

export interface Armed {
  /** What reached the target so far; null when its document is gone (it navigated). */
  state(): Promise<Delivery | null>;
  off(): Promise<void>;
  /** Source for a page function that returns whether the guards still hold (for script actions). */
  readonly holds: string;
}

/**
 * Right before input: the gate, then the guards armed in the page (checked there, and re-checked on every
 * event that reaches it), then the target's role and name re-read. Fails closed: nothing armed, nothing sent.
 */
export async function arm(tab: number, session: string, t: Target, expect: Expect | undefined, o: { types: string[]; focus?: boolean; typing?: boolean }): Promise<Armed> {
  const fs = await gate(tab, session, t);
  if (expect !== undefined && (typeof expect !== "object" || expect === null)) fail("bad_request", "expect must be an object");
  if (expect?.url !== undefined && (await chrome.tabs.get(tab)).url !== expect.url) guard("url", "the tab's URL isn't the expected one");
  let field: { objectId: string } | null = null;
  if (expect?.field !== undefined) {
    const f = await resolve(tab, expect.field, fs);
    if (f.frameId !== t.frameId) fail("bad_request", "expect.field must be in the same frame as the element");
    const ctx = await world(tab, t.frameId, t.loaderId);
    field = (await send(tab, "DOM.resolveNode", { backendNodeId: f.backendNodeId, executionContextId: ctx, objectGroup: "abu" })).object;
  }
  const g = {
    url: expect?.url !== undefined && !t.frame.parentId ? expect.url : null,
    title: expect?.title !== undefined && !t.frame.parentId, // (a frame's document.title isn't the tab's)
    value: expect?.value ?? null, sameForm: Boolean(expect?.same_form), types: o.types, focus: Boolean(o.focus), typing: Boolean(o.typing),
  };
  const r = await callOn<{ guard?: string; token?: string }>(tab, t, ARM, [field, g]);
  if (r.guard) guard(r.guard, "a guard in expect didn't hold");
  const token = r.token!;
  const armed: Armed = {
    state: () => inFrame(tab, t.frame, `function() { const s = (globalThis.__abuArms || {})['${token}'];
      return s ? {down: s.down, up: s.up, click: s.click, touched: s.touched, keys: s.keys, blocked: s.blocked, changed: s.changed, missed: s.missed, stray: s.stray, cut: s.cut} : null; }`).catch((e) => {
      if (e.code === "dialog_open") throw e;
      return null;
    }),
    // A dialog the action opened keeps the page from answering: the watch comes down once it closes.
    off: () => inFrame(tab, t.frame, `function() { const s = (globalThis.__abuArms || {})['${token}']; if (s) s.off(); }`).then(
      () => {},
      (e) => void (e?.code === "dialog_open" && afterDialog(tab, () => armed.off())),
    ),
    holds: `(() => { const s = (globalThis.__abuArms || {})['${token}']; return !!s && s.holds(); })()`,
  };
  try {
    if (expect?.title !== undefined) {
      const title = await tabTitle(tab); // re-read after arming, like the name below: the page holds to what it shows now
      if (title !== expect.title) guard("title", "the tab's title isn't the expected one", title);
    }
    if (t.ref) {
      // re-read after arming: what the page shows from here on is held to this by the fingerprint
      const ax = await send(tab, "Accessibility.getPartialAXTree", { backendNodeId: t.backendNodeId, fetchRelatives: false }).catch(() => null);
      const n = ax?.nodes?.find((x: any) => x.backendDOMNodeId === t.backendNodeId);
      const name = n ? await shownName(tab, t, n) : null;
      if (!n || (n.role?.value ?? "") !== t.role || name !== t.name) stale();
      if (expect?.name !== undefined && name !== expect.name) guard("name", "the element's name isn't the expected one", name);
    }
  } catch (e) {
    await armed.off(); // nothing will be sent: the page keeps no listeners of this arm
    throw e;
  }
  return armed;
}

/** After input: the watch says the target changed under it, or the input went elsewhere. */
export function delivered(d: Delivery | null, hadExpect: boolean) {
  if (d?.changed) {
    if (hadExpect) guard("changed", "the element or the guarded field changed right before the input; it was stopped", undefined, "unknown");
    fail("stale_ref", "the element changed right before the input; it was stopped: take a new snapshot", "unknown");
  }
}

/**
 * A point in the visible part of the element (top-level viewport, CSS px), after scrolling it into view, with
 * the size of that part and the page's scroll offset (`sx`, `sy`).
 */
export async function visiblePoint(tab: number, t: Target): Promise<{ x: number; y: number; w: number; h: number; sx: number; sy: number }> {
  await send(tab, "DOM.scrollIntoViewIfNeeded", { backendNodeId: t.backendNodeId }).catch((e) => {
    if (e.code === "dialog_open") throw e;
  });
  const q = await send(tab, "DOM.getContentQuads", { backendNodeId: t.backendNodeId }).catch((e) => {
    if (e.code === "dialog_open") throw e;
    return { quads: [] };
  });
  const vp = (await send(tab, "Page.getLayoutMetrics")).cssVisualViewport;
  let best: { x: number; y: number; w: number; h: number; sx: number; sy: number } | null = null;
  for (const quad of q.quads as number[][]) {
    const xs = [quad[0], quad[2], quad[4], quad[6]], ys = [quad[1], quad[3], quad[5], quad[7]];
    const left = Math.max(Math.min(...xs), 0), right = Math.min(Math.max(...xs), vp.clientWidth);
    const top = Math.max(Math.min(...ys), 0), bottom = Math.min(Math.max(...ys), vp.clientHeight);
    const w = right - left, h = bottom - top;
    if (w >= 1 && h >= 1 && (!best || w * h > best.w * best.h)) best = { x: (left + right) / 2, y: (top + bottom) / 2, w, h, sx: vp.pageX, sy: vp.pageY };
  }
  return best ?? fail("not_hit", "the element isn't visible on the page (hidden, empty or off-screen)", "no");
}

/**
 * Whether a real pointer lands on the element or inside it (shadow roots included). (x, y) are document
 * coordinates of the top frame (viewport point plus scroll offset): what DOM.getNodeForLocation takes.
 */
export async function hits(tab: number, t: Target, x: number, y: number): Promise<boolean> {
  const hit = await send(tab, "DOM.getNodeForLocation", { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: false }).catch((e) => {
    if (e.code === "dialog_open") throw e;
    return null;
  });
  if (!hit || hit.frameId !== t.frameId) return false;
  if (hit.backendNodeId === t.backendNodeId) return true;
  const ctx = await world(tab, t.frameId, t.loaderId);
  const h = await send(tab, "DOM.resolveNode", { backendNodeId: hit.backendNodeId, executionContextId: ctx, objectGroup: "abu" }).catch(() => null);
  return Boolean(h) && (await callOn(tab, t, "function(h) { return within(this, h); }", [h.object]));
}

/** What a pointer lands on, as an agent reads it. Page-derived: results carrying it are untrusted. */
export interface Hit { role: string; name: string; ref?: string }

// Roles that say nothing about what was hit: the walk goes on to the element around them.
const BLAND = new Set(["generic", "none", "presentation", "StaticText", "InlineTextBox", "LineBreak", "paragraph", "LabelText"]);

/**
 * The element a node belongs to, as a snapshot would name it: the node or its nearest accessibility ancestor
 * that has a ref (from an earlier snapshot) or a telling role. Null when the tree can't say (it never fails
 * the action, but for an open dialog).
 */
export async function describe(tab: number, f: Frame, backendNodeId: number): Promise<Hit | null> {
  const ax = await send(tab, "Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: true }).catch((e) => {
    if (e.code === "dialog_open") throw e;
    return null;
  });
  const nodes: any[] = ax?.nodes ?? [];
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const first = nodes.find((x) => x.backendDOMNodeId === backendNodeId);
  let n = first;
  for (let i = 0; n && i < 30; i++, n = byId.get(n.parentId)) {
    const role = String(n.role?.value ?? "");
    const r = n.backendDOMNodeId ? refs.refOf(tab, f.id, f.loaderId, n.backendDOMNodeId) : undefined;
    if (r && r.role === role) return { role: r.shown, name: r.name.slice(0, 100), ref: r.ref };
    if (role === "RootWebArea") break; // the document itself names nothing: say the hit was a plain element
    if (!n.ignored && role && !BLAND.has(role)) return { role, name: String(n.name?.value ?? "").slice(0, 100) };
  }
  return first ? { role: String(first.role?.value || "generic"), name: "" } : null;
}

/**
 * What a pointer at a viewport point of the top frame lands on (null: nothing abu can name). Nothing is read
 * from a frame the site lists block.
 */
export async function describePoint(tab: number, x: number, y: number, fs?: Map<string, Frame>): Promise<Hit | null> {
  const vp = (await send(tab, "Page.getLayoutMetrics")).cssVisualViewport;
  const hit = await send(tab, "DOM.getNodeForLocation", { x: Math.round(x + vp.pageX), y: Math.round(y + vp.pageY), includeUserAgentShadowDOM: false }).catch((e) => {
    if (e.code === "dialog_open") throw e;
    return null;
  });
  if (!hit) return null;
  fs ??= await frames(tab);
  const f = fs.get(hit.frameId);
  return f && frameAllowed(f, fs) ? describe(tab, f, hit.backendNodeId) : null;
}

/** Click point: centre of the visible part, which must be the element's. When it isn't, says what covers it. */
export async function aim(tab: number, t: Target) {
  const p = await visiblePoint(tab, t);
  if (!(await hits(tab, t, p.x + p.sx, p.y + p.sy))) {
    const by = await describePoint(tab, p.x, p.y);
    fail("not_hit", "something else covers the element at its click point", "no", by ? { covered_by: by, untrusted: true } : undefined);
  }
  return p;
}

/** Facts page.inspect reports and the guards check. Values of password fields never leave this function's caller. */
export async function facts(tab: number, t: Target) {
  const f = await callOn<{ editable: boolean; search: boolean; value: string | null; password: boolean }>(tab, t, `function() {
    const el = box(this) || this;
    const words = [el.type, el.name, el.id, el.getAttribute('role'), el.getAttribute('aria-label'), el.getAttribute('placeholder'),
      el.form && el.form.getAttribute('role'), el.form && el.form.getAttribute('action')].filter(Boolean).join(' ').toLowerCase();
    const search = el.type === 'search' || /\\b(search|searchbox|query|find)\\b/.test(words) || el.name === 'q' || !!el.closest('[role=search]');
    const value = el.tagName === 'SELECT' ? [...el.selectedOptions].map(o => o.label).join(', ') : read(el);
    return {editable: plain(el) || valued(el) || el.isContentEditable || el.getAttribute('role') === 'textbox', search, value,
      password: el.tagName === 'INPUT' && el.type === 'password'};
  }`);
  if (t.role === "searchbox") f.search = true;
  return f;
}

/** An opaque id of the element's form or composer box (equal for elements that belong together), or null. */
export async function formId(tab: number, t: Target): Promise<string | null> {
  const r = await callOn(tab, t, "function() { return formOf(this); }", [], false);
  if (!r?.objectId) return null;
  const d = await send(tab, "DOM.describeNode", { objectId: r.objectId });
  return `f${d.node.backendNodeId}`;
}

export interface Expect { url?: string; title?: string; name?: string; field?: string; value?: string; same_form?: boolean }

const guard = (which: string, message: string, actual?: unknown, applied: "no" | "unknown" = "no"): never =>
  fail("expect_failed", message, applied, actual === undefined ? { guard: which } : { guard: which, actual, untrusted: true });

const tabTitle = async (tab: number) => (await chrome.tabs.get(tab)).title ?? "";

/** Checks `expect` right before input is sent (inside the tab's queue). */
export async function checkExpect(tab: number, expect: Expect | undefined, target: Target | null, fs: Map<string, Frame>) {
  if (!expect) return;
  if (typeof expect !== "object") fail("bad_request", "expect must be an object");
  if (expect.url !== undefined) {
    const url = (await chrome.tabs.get(tab)).url ?? "";
    if (url !== expect.url) guard("url", "the tab's URL isn't the expected one", url);
  }
  if (expect.title !== undefined) {
    const title = await tabTitle(tab);
    if (title !== expect.title) guard("title", "the tab's title isn't the expected one", title);
  }
  if (expect.name !== undefined) {
    if (!target) fail("bad_request", "expect.name needs a ref");
    if (target!.name !== expect.name) guard("name", "the element's name isn't the expected one", target!.name);
  }
  if (expect.value !== undefined && expect.field === undefined) fail("bad_request", "expect.value needs expect.field");
  if (expect.same_form && (!target || expect.field === undefined)) fail("bad_request", "expect.same_form needs a ref and expect.field");
  if (expect.field === undefined) return;
  const field = await resolve(tab, expect.field, fs);
  if (expect.value !== undefined) {
    const v = await callOn<{ value: string | null; password: boolean; rich: boolean }>(tab, field, `function() {
      const el = box(this); const value = el ? read(el) : null;
      return {value, password: !!el && el.tagName === 'INPUT' && el.type === 'password', rich: !!el && !plain(el)};
    }`);
    const same = v.value !== null && (v.rich ? canonJs(v.value) === canonJs(expect.value) : v.value === expect.value);
    if (!same) guard("value", "the field doesn't hold the expected text", v.password ? undefined : v.value);
  }
  if (expect.same_form) {
    const [a, b] = [await formId(tab, target!), await formId(tab, field)];
    const together = !!a && a === b;
    if (!together || !(await callOn<boolean>(tab, field, "function() { return isTheField(this); }"))) {
      // say why: a form with several text fields can't tie its button to one of them
      const n = await callOn<number>(tab, target!, "function() { const f = formAround(this); return f ? fields(f).length : 0; }");
      guard("same_form", n > 1
        ? `the element's form holds ${n} text fields, so it can't be tied to the one field: refused`
        : together ? "the field isn't the one text field that form or message box shows"
        : "the element and the field don't belong to the same form or message box");
    }
  }
}

/** The same whitespace and quote folding the page-side `canon` does. */
export const canonJs = (s: string) =>
  s.replace(/[\u200b-\u200d\u2060\ufeff]/g, "").replace(/[\u2018\u2019\u201a\u201b]/g, "'").replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[^\S\n]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
