/**
 * Real input through chrome.debugger (docs/architecture.md, Input): click with aiming and a watch on the
 * trusted events, type with read-back, keys, wheel, selects, hover and file inputs. Every method runs inside
 * the tab's queue (page.ts) and returns an observation (click, type and press: unless `observe: false`).
 */
import { AbuError, acting, fail } from "./errors";
import * as cursor from "./cursor";
import { cdp, chooser, dropChooser, onCdpEvent } from "./debugger";
import * as el from "./element";
import * as upload from "./upload";
import { sentInput } from "./tabs";
import { observe, observes, settle, watch, type Watch } from "./observe";
import { shortUrl, stuck } from "./events";

type P = Record<string, any>;

/** Sends one input event; false when a dialog opened before it was handled (the page is blocked). */
async function dispatch(tab: number, method: string, params: object): Promise<boolean> {
  return (await el.orDialog(tab, cdp(tab, method, params))) !== el.DIALOG;
}

/** acting(), for input that lets a page open a tab (tabs.ts): what it opens right after is the session's. */
const activating = <T>(tab: number, work: (sent: () => void) => Promise<T>) =>
  acting((sent) => work(() => (sentInput(tab), sent())));

/**
 * `submit`: the form the action may have sent; if the page stayed put, the fields that kept it back are reported.
 * `look: false`: no wait for the page and no snapshot, so the session's baseline stays what it last saw.
 */
async function finish<T extends object>(tab: number, session: string, w: Watch, result: T, expectNav = false, submit?: SubmitWatch | null, look = true) {
  const settled = look && (await settle(tab, w, expectNav));
  const invalid = submit && !w.nav ? await invalidFields(tab, submit) : null;
  return { ...result, ...(invalid ? { invalid } : {}), observation: look ? await observe(session, tab, settled) : null, untrusted: true };
}

/**
 * Watches, from before the input, the form it may submit. `click`: `this` must be the form's submit button (or in
 * it); `field`: `this` is the input Enter goes to; `focused`: the focused input. When the browser holds a submit
 * back (a field fails required, pattern, type=email...) it fires `invalid` at the fields and no `submit`. Null when
 * the input can't submit a form; else held() names, after the input, the fields that kept it back. A form the page
 * sends itself and then clears isn't held back.
 */
const SUBMIT_WATCH = `function(kind) {
  const el = kind === 'focused' ? deepActive() : kind === 'field' ? (box(this) || this) : this;
  if (!el || !el.closest) return null;
  let form = el.form;
  if (kind === 'click') {
    const b = el.closest('button, input[type=submit], input[type=image]');
    if (!b || !b.form || (b.tagName === 'BUTTON' && b.type !== 'submit') || b.formNoValidate) return null;
    form = b.form;
  } else if (el.tagName !== 'INPUT') return null; // Enter sends a form only from an input
  if (!form || form.noValidate) return null;
  let submitted = false, refused = false;
  const on = e => {
    if (e.type === 'submit') submitted = submitted || e.target === form;
    else refused = refused || e.target.form === form;
  };
  // neither event leaves a shadow root: listen at the form's own
  const root = form.getRootNode() === document ? window : form.getRootNode();
  const listen = method => ['submit', 'invalid'].forEach(type => root[method](type, on, true));
  listen('addEventListener');
  setTimeout(() => listen('removeEventListener'), 120000);
  return {held() {
    listen('removeEventListener');
    const bad = refused && !submitted ? [...form.elements].filter(e => e.willValidate && !e.validity.valid) : [];
    return bad.length ? bad.slice(0, 10) : null;
  }};
}`;

type Submit = { kind: "click" | "field"; t: el.Target } | { kind: "focused" };
interface SubmitWatch { objectId: string; frame: el.Frame }

/** Puts SUBMIT_WATCH up, right before the input; null when there's no form to watch. */
async function watchSubmit(tab: number, s: Submit): Promise<SubmitWatch | null> {
  try {
    const frame = s.kind === "focused" ? el.mainFrame(await el.frames(tab)) : s.t.frame;
    const r = s.kind === "focused"
      ? await el.inFrame(tab, frame, `function() { return (${SUBMIT_WATCH}).call(null, 'focused'); }`, false)
      : await el.callOn(tab, s.t, SUBMIT_WATCH, [s.kind], false);
    return r?.objectId ? { objectId: r.objectId, frame } : null;
  } catch {
    return null; // only a report about the page: the action goes on without it
  }
}

/** What the page says about each field that blocked a submit: its ref (if a snapshot gave it one), name and message. */
async function invalidFields(tab: number, s: SubmitWatch): Promise<{ ref?: string; role: string; name: string; message: string }[] | null> {
  try {
    const list = (await el.send(tab, "Runtime.callFunctionOn", { objectId: s.objectId, functionDeclaration: "function() { return this.held(); }" })).result;
    if (list?.subtype !== "array") return null;
    const props = (await el.send(tab, "Runtime.getProperties", { objectId: list.objectId, ownProperties: true })).result as any[];
    const out = [];
    for (const p of props.filter((x) => /^\d+$/.test(x.name) && x.value?.objectId)) {
      const objectId = p.value.objectId;
      const { node } = await el.send(tab, "DOM.describeNode", { objectId });
      const msg = await el.send(tab, "Runtime.callFunctionOn", { objectId, functionDeclaration: "function() { return this.validationMessage; }", returnByValue: true });
      const hit = await el.describe(tab, s.frame, node.backendNodeId);
      out.push({ ...(hit?.ref ? { ref: hit.ref } : {}), role: hit?.role ?? "", name: hit?.name ?? "", message: String(msg.result?.value ?? "").slice(0, 300) });
    }
    return out.length ? out : null;
  } catch {
    return null; // a report about the page: never fails the action that already ran
  }
}

const MODIFIERS: Record<string, [number, string, string, number]> = {
  Alt: [1, "Alt", "AltLeft", 18], Option: [1, "Alt", "AltLeft", 18],
  Control: [2, "Control", "ControlLeft", 17], Ctrl: [2, "Control", "ControlLeft", 17],
  Meta: [4, "Meta", "MetaLeft", 91], Cmd: [4, "Meta", "MetaLeft", 91], Command: [4, "Meta", "MetaLeft", 91],
  Shift: [8, "Shift", "ShiftLeft", 16],
};

function modifierBits(list: unknown): number {
  if (list === undefined) return 0;
  if (!Array.isArray(list)) fail("bad_request", "modifiers must be a list like [\"Shift\"]");
  return (list as unknown[]).reduce<number>((bits, m) => bits | (MODIFIERS[String(m)]?.[0] ?? fail("bad_request", "unknown modifier")), 0);
}

// --- click -------------------------------------------------------------------------------------------

const CLICK_EVENTS = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "dblclick", "contextmenu"];
// keyup is there only to stop the release of a stopped press (element.ts, ARM). It is never judged: after Tab or
// Enter the focus is rightly somewhere else when the key comes up.
const KEY_EVENTS = ["keydown", "keypress", "beforeinput", "keyup"];

function clickOptions(p: P) {
  const button = p.button ?? "left";
  const bit = ({ left: 1, right: 2, middle: 4 } as Record<string, number>)[button] ?? fail("bad_request", "button must be left, right or middle");
  const count = p.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 3) fail("bad_request", "count must be 1, 2 or 3");
  return { button, bit, count, modifiers: modifierBits(p.modifiers) };
}

/**
 * A real click at (x, y) (the watch is armed by the caller). A pressed button is always let go. `check` runs with
 * the pointer there, before each press, and stops the click by throwing.
 */
async function pressAt(tab: number, x: number, y: number, o: ReturnType<typeof clickOptions>, check?: () => Promise<unknown>): Promise<"dialog" | "done"> {
  let down: object | null = null;
  try {
    if (!(await dispatch(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: o.modifiers }))) return "dialog";
    for (let c = 1; c <= o.count; c++) {
      await check?.();
      const ev = { x, y, button: o.button, clickCount: c, modifiers: o.modifiers };
      down = ev;
      if (!(await dispatch(tab, "Input.dispatchMouseEvent", { ...ev, type: "mousePressed", buttons: o.bit }))) return "dialog";
      const up = dispatch(tab, "Input.dispatchMouseEvent", { ...ev, type: "mouseReleased", buttons: 0 });
      down = null;
      if (!(await up)) return "dialog";
    }
    return "done";
  } finally {
    if (down) void cdp(tab, "Input.dispatchMouseEvent", { ...down, type: "mouseReleased", buttons: 0 }).catch(() => {});
  }
}

/**
 * `check` for a press at (x, y): the press's own move there lets the page react (it can bring a blocked frame up
 * under the pointer), so the frame under the pointer is judged again before the button goes down. The page has seen
 * the move, so this never says `applied: "no"`.
 */
const frameUnder = (tab: number, x: number, y: number) => async () =>
  el.frameAt(tab, await el.frames(tab), x, y).catch((e: AbuError) => Promise.reject(new AbuError(e.code, e.message, "unknown", e.data)));

/** Reads the watch after a press: a target that changed, or a press that landed elsewhere, is an error. */
async function pressed(armed: el.Armed, hadExpect: boolean): Promise<boolean> {
  const d = await armed.state();
  el.delivered(d, hadExpect);
  if (!d) return true; // the document went away under the click: it navigated
  if (!d.down && !d.click && d.missed) fail("not_hit", "the press landed on something else (it moved or got covered); it was stopped", "unknown");
  return d.click || d.down;
}

/** How long the page gets to show what hovering shows, before the guards are armed. */
const HOVER_MS = 50;

/**
 * Puts the pointer on a ref'd element before its guards are armed, so what the page shows on hover (an icon, a
 * toolbar, a new attribute) is part of what is checked, not a change that stops the press. Returns where the
 * element is now.
 */
async function approach(tab: number, t: el.Target, at: { x: number; y: number }) {
  await dispatch(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
  await el.sleep(HOVER_MS);
  return el.aim(tab, t);
}

/** The element at a viewport point, as a target, and what it is (coordinate clicks and hovers). */
async function targetAt(tab: number, x: number, y: number, fs: Map<string, el.Frame>): Promise<{ t: el.Target; hit: el.Hit | null }> {
  const { frame: f, backendNodeId } = await el.frameAt(tab, fs, x, y);
  const t = { ref: "", frameId: f.id, loaderId: f.loaderId, backendNodeId, role: "", name: "", shown: "", frame: f };
  return { t, hit: await el.describe(tab, f, backendNodeId) };
}

/** A viewport point given as x and y, or null when neither is; half a point is a bad request. */
function pointOf(p: P, xk = "x", yk = "y"): { x: number; y: number } | null {
  if (p[xk] === undefined && p[yk] === undefined) return null;
  if (typeof p[xk] !== "number" || typeof p[yk] !== "number" || !Number.isFinite(p[xk]) || !Number.isFinite(p[yk])) {
    fail("bad_request", `${xk} and ${yk} must both be numbers (viewport CSS pixels)`);
  }
  return { x: p[xk], y: p[yk] };
}

function armDownloads() {
  const seen: chrome.downloads.DownloadItem[] = [];
  const on = (d: chrome.downloads.DownloadItem) => void seen.push(d);
  chrome.downloads.onCreated.addListener(on);
  return { seen, stop: () => chrome.downloads.onCreated.removeListener(on) };
}

/** The download the click started, if one started within 60 s, and how sure abu is that it was this tab's. */
async function awaitDownload(arm: ReturnType<typeof armDownloads>, page: string) {
  const end = Date.now() + 60_000;
  while (!arm.seen.length && Date.now() < end) await el.sleep(100);
  if (arm.seen.length) await el.sleep(1000); // others that started in the same moment
  arm.stop();
  if (!arm.seen.length) return null;
  const get = async (id: number) => (await chrome.downloads.search({ id }))[0];
  let first = (await get(arm.seen[0].id)) ?? arm.seen[0];
  while (!first.filename && first.state === "in_progress" && Date.now() < end) {
    await el.sleep(200);
    first = (await get(first.id)) ?? first;
  }
  const likely = arm.seen.length === 1 && first.referrer === page;
  const out: Record<string, unknown> = { id: first.id, path: first.filename, state: first.state, attribution: likely ? "likely" : "unknown", ...stuck(first) };
  if (!likely) out.candidates = arm.seen.map((d) => ({ id: d.id, url: shortUrl(d.finalUrl || d.url), referrer: shortUrl(d.referrer) }));
  return out;
}

/** A script action found the guards broken before it ran: nothing was done. */
const changedBefore = (hadExpect: boolean): never =>
  hadExpect
    ? fail("expect_failed", "the element or the guarded field changed right before the input", "no", { guard: "changed" })
    : fail("stale_ref", "the element changed right before the input: take a new snapshot", "no");

/**
 * A real click on `ref` or at the point (x, y). A point click reports what it landed on (`hit`). With
 * `force` (or `strategy: "script"`), the ref'd element is clicked by script even when something covers it
 * or it isn't visible: the site lists and guards still hold, and the result says `forced` and, when known,
 * what covered it (`covered_by`).
 */
export function click(tab: number, session: string, p: P) {
  const opts = clickOptions(p), look = observes(p);
  if (p.strategy !== undefined && p.strategy !== "script") fail("bad_request", "strategy must be \"script\" or left out");
  if (p.force !== undefined && typeof p.force !== "boolean") fail("bad_request", "force must be true or false");
  const at = p.ref === undefined ? pointOf(p) : null;
  const force = p.force === true;
  if (force && p.ref === undefined) fail("bad_request", "force needs a ref; it doesn't apply to x, y");
  if ((force || p.strategy === "script") && (opts.button !== "left" || opts.count !== 1 || opts.modifiers)) {
    fail("bad_request", "a forced click is one left click without modifiers");
  }
  return activating(tab, async (sent) => {
    const fs = await el.frames(tab);
    const pointed = at ? await targetAt(tab, at.x, at.y, fs) : null;
    const t = pointed ? pointed.t : await el.resolve(tab, p.ref, fs);
    await el.checkExpect(tab, p.expect, at ? null : t, fs); // early: before anything the page can see
    let coveredBy: unknown = null;
    if (force) {
      // what a real click would have hit, for the result; a forced click doesn't need the point
      await el.aim(tab, t).catch((e) => {
        if (!(e instanceof AbuError && e.code === "not_hit")) throw e;
        coveredBy = (e.data as { covered_by?: unknown } | undefined)?.covered_by ?? null;
      });
    }
    const pt = p.strategy === "script" || force ? null : at ?? (await el.aim(tab, t));
    if (pt) cursor.show(tab, { kind: "click", x: pt.x, y: pt.y, button: opts.button, count: opts.count });
    const page = (await chrome.tabs.get(tab)).url ?? "";
    const w = await watch(tab);
    const downloads = p.expect_download ? armDownloads() : null;
    let armed: el.Armed | null = null;
    try {
      const to = pt && !at ? await approach(tab, t, pt) : pt; // a point is what it is; a ref is hovered first
      armed = await el.arm(tab, session, t, p.expect, { types: CLICK_EVENTS, hovered: Boolean(to && !at) });
      const submit = await watchSubmit(tab, { kind: "click", t });
      let delivered = true;
      if (!to) {
        sent();
        if (!(await el.callOn(tab, t, `function() { if (!${armed.holds}) return false; this.click(); return true; }`))) changedBefore(p.expect !== undefined);
      } else {
        sent();
        const press = async (to: { x: number; y: number }) =>
          (await pressAt(tab, to.x, to.y, opts, frameUnder(tab, to.x, to.y))) === "done" ? await pressed(armed!, p.expect !== undefined) : true;
        delivered = await press(to).catch(async (e) => {
          // The element moved from under the press, as it does when the browser's "started debugging" bar appears just
          // after abu attaches. Once more, but only if nothing at all reached it: it may act on pointerdown alone.
          if (at || !(e instanceof AbuError && e.code === "not_hit") || (await armed!.state())?.touched !== false) throw e;
          await el.checkExpect(tab, p.expect, t, fs);       // a frame's own watch doesn't cover the page around it
          return press(await el.aim(tab, t).catch(() => Promise.reject(e)));   // can't aim again: the first answer stands
        });
      }
      const result: Record<string, unknown> = { delivered };
      if (pointed) result.hit = pointed.hit;
      if (force) {
        result.forced = true;
        if (coveredBy) result.covered_by = coveredBy;
      }
      if (downloads) result.download = await awaitDownload(downloads, page);
      return await finish(tab, session, w, result, false, submit, look);
    } finally {
      downloads?.stop();
      w.stop();
      void armed?.off();
    }
  });
}

// --- keys --------------------------------------------------------------------------------------------

const NAMED: Record<string, [string, string, number, string?]> = {
  Enter: ["Enter", "Enter", 13, "\r"], Tab: ["Tab", "Tab", 9], Escape: ["Escape", "Escape", 27], Esc: ["Escape", "Escape", 27],
  Backspace: ["Backspace", "Backspace", 8], Delete: ["Delete", "Delete", 46], Insert: ["Insert", "Insert", 45],
  ArrowUp: ["ArrowUp", "ArrowUp", 38], ArrowDown: ["ArrowDown", "ArrowDown", 40], ArrowLeft: ["ArrowLeft", "ArrowLeft", 37],
  ArrowRight: ["ArrowRight", "ArrowRight", 39], Home: ["Home", "Home", 36], End: ["End", "End", 35],
  PageUp: ["PageUp", "PageUp", 33], PageDown: ["PageDown", "PageDown", 34], Space: [" ", "Space", 32, " "],
};

interface Key { key: string; code: string; vk: number; text?: string; modifiers: number; commands?: string[] }

export function parseKeys(keys: unknown): Key {
  if (typeof keys !== "string" || !keys) return fail("bad_request", "keys must be a string like \"Enter\" or \"Control+A\"");
  const parts = keys.endsWith("++") ? [...keys.slice(0, -2).split("+"), "+"] : keys.split("+");
  const name = parts.pop()!;
  const modifiers = modifierBits(parts.filter(Boolean));
  let k: Key;
  if (NAMED[name]) {
    const [key, code, vk, text] = NAMED[name];
    k = { key, code, vk, text, modifiers };
  } else if (/^F([1-9]|1[0-2])$/.test(name)) {
    k = { key: name, code: name, vk: 111 + Number(name.slice(1)), modifiers };
  } else if ([...name].length === 1) {
    const up = name.toUpperCase();
    const letter = /^[a-z]$/i.test(name), digit = /^[0-9]$/.test(name);
    const ch = letter && modifiers & 8 ? up : letter ? name.toLowerCase() : name;
    k = { key: ch, code: letter ? `Key${up}` : digit ? `Digit${name}` : "", vk: letter || digit ? up.charCodeAt(0) : 0, text: ch, modifiers };
  } else return fail("bad_request", "unknown key in keys");
  if (modifiers & 7) delete k.text; // with Control, Alt or Meta held a key types nothing
  if (k.code === "KeyA" && modifiers & 6) k.commands = ["selectAll"]; // what makes it work on a Mac too
  return k;
}

/** Presses and releases a key combination; false when a dialog opened midway. Keys are always let go. */
async function pressKey(tab: number, k: Key): Promise<boolean> {
  const mods = Object.values(MODIFIERS).filter(([bit], i, all) => k.modifiers & bit && all.findIndex(([b]) => b === bit) === i);
  const down: [string, string, number, number][] = []; // pressed and not yet released: key, code, vk, modifier bit
  let held = 0;
  const ev = (type: string, key: string, code: string, vk: number, extra: object = {}) =>
    dispatch(tab, "Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: vk, modifiers: held, ...extra });
  const up = () => {
    const [key, code, vk, bit] = down.pop()!;
    held &= ~bit;
    return ev("keyUp", key, code, vk);
  };
  // A page can move the focus on any key (Control's keydown focusing a blocked frame): check before each one.
  const focusOk = async () => el.checkFocusedFrame(tab, await el.frames(tab));
  try {
    for (const [bit, key, code, vk] of mods) {
      await focusOk();
      held |= bit;
      down.push([key, code, vk, bit]);
      if (!(await ev("rawKeyDown", key, code, vk))) return false;
    }
    const extra: Record<string, unknown> = k.text ? { text: k.text, unmodifiedText: k.text } : {};
    if (k.commands) extra.commands = k.commands;
    await focusOk();
    down.push([k.key, k.code, k.vk, 0]);
    if (!(await ev(k.text ? "keyDown" : "rawKeyDown", k.key, k.code, k.vk, extra))) return false;
    while (down.length) if (!(await up())) return false;
    return true;
  } finally {
    while (down.length) void up().catch(() => {});
  }
}

const FOCUSED_IN = "function() { const a = deepActive(); return !!a && within(this, a); }";

/** After keys or text went out under a watch: a changed target, or input stopped elsewhere, is an error. */
async function keysLanded(armed: el.Armed, hadExpect: boolean) {
  const d = await armed.state();
  el.delivered(d, hadExpect);
  if (d?.stray) fail("not_focused", "the focus left the field; the input was stopped", "unknown");
}

export function press(tab: number, session: string, p: P) {
  const k = parseKeys(p.keys), look = observes(p);
  return activating(tab, async (sent) => {
    const fs = await el.frames(tab);
    let t: el.Target | null = null;
    if (p.ref !== undefined) {
      t = await el.resolve(tab, p.ref, fs);
      if (!(await el.callOn(tab, t, FOCUSED_IN))) fail("not_focused", "the focus isn't in that field", "no");
    }
    // the focus may be in a frame inside the field (the page can put a blocked frame there): keys go there
    await el.checkFocusedFrame(tab, fs);
    await el.checkExpect(tab, p.expect, t, fs);
    const w = await watch(tab);
    let armed: el.Armed | null = null;
    try {
      if (t) {
        armed = await el.arm(tab, session, t, p.expect, { types: KEY_EVENTS, focus: true });
        await el.checkFocusedFrame(tab, await el.frames(tab));
      } else {
        const now = await el.gate(tab, session);
        await el.checkFocusedFrame(tab, now);
        await el.checkExpect(tab, p.expect, null, now);
        // The keys go to whatever has the focus, but a guarded field is held to its text up to the key, as with a ref.
        if (p.expect?.field !== undefined) armed = await el.arm(tab, session, await el.resolve(tab, p.expect.field, now), p.expect, { types: KEY_EVENTS });
      }
      const enter = k.key === "Enter" && !k.modifiers;
      const submit = enter ? await watchSubmit(tab, t ? { kind: "field", t } : { kind: "focused" }) : null;
      sent();
      if ((await pressKey(tab, k)) && armed) await keysLanded(armed, p.expect !== undefined);
      return await finish(tab, session, w, {}, false, submit, look);
    } finally {
      w.stop();
      void armed?.off();
    }
  });
}

// --- type ----------------------------------------------------------------------------------------------

// Date, time, colour and range inputs don't take typed text the same way everywhere: their value is set.
const PREP = `function() {
  if (valued(this)) return {kind: 'value'};
  const b = box(this);
  if (!b || !(plain(b) || b.isContentEditable)) return {kind: null};
  return {kind: plain(b) ? 'plain' : 'rich', password: b.tagName === 'INPUT' && b.type === 'password', before: read(b)};
}`;

// 'in': focus is in the field. 'frame': in a frame inside the field (an editor that types in its own
// document): typing goes there, unchecked. 'out': elsewhere; with force, focus() the field first.
const FOCUS = `function(force) {
  const b = box(this);
  if (!b) return {f: 'out', password: false};
  const password = () => b.tagName === 'INPUT' && b.type === 'password';
  const at = () => { const a = deepActive(); return !a || !within(b, a) ? 'out' : (a.tagName === 'IFRAME' || a.tagName === 'FRAME') ? 'frame' : 'in'; };
  if (force && at() === 'out') b.focus();
  return {f: at(), password: password()};
}`;

// After select-all: a plain field that didn't select everything is selected by script. Appending: caret to the end.
const CARET = `function(replace) {
  const b = box(this);
  if (plain(b)) {
    try {
      if (replace && !(b.selectionStart === 0 && b.selectionEnd === b.value.length)) b.select();
      if (!replace) b.setSelectionRange(b.value.length, b.value.length);
    } catch (e) { if (replace) b.select(); }
    return;
  }
  if (replace) return;
  const r = document.createRange(); r.selectNodeContents(b); r.collapse(false);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}`;

// The native setter (the page can't have changed it in this world), then the events a person's edit fires,
// then what the field holds after the page's handlers. A value the field doesn't take (it would clean it up
// into something else) is put back and refused.
const SET_VALUE = (holds: string) => `function(text) {
  if (!${holds}) return {changed: true};
  const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'), before = this.value;
  d.set.call(this, text);
  if (this.value !== text) { d.set.call(this, before); return {refused: true}; }
  this.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
  this.dispatchEvent(new Event('change', {bubbles: true}));
  return {now: this.value};
}`;

/** input.type on a date, time, colour or range input: the value is set, in the field's own format. */
async function setValue(tab: number, session: string, t: el.Target, p: P, sent: () => void) {
  if (p.replace === false || p.submit === true) fail("bad_request", "that field takes a whole value: replace and submit don't apply");
  const w = await watch(tab);
  let armed: el.Armed | null = null;
  try {
    armed = await el.arm(tab, session, t, p.expect, { types: [] });
    sent();
    const r = await el.callOn(tab, t, SET_VALUE(armed.holds), [p.text]);
    if (r.changed) changedBefore(p.expect !== undefined);
    if (r.refused) fail("bad_request", "the field doesn't take that value: dates go as 2024-12-31, times as 13:45, months as 2024-12, weeks as 2024-W52, colours as #12ab34, ranges as a number in range", "no");
    const result: Record<string, unknown> = { check: r.now === p.text ? "ok" : "differs" };
    if (r.now !== p.text) result.value = r.now; // the page's handlers changed it
    return await finish(tab, session, w, result, false, null, p.observe !== false);
  } finally {
    w.stop();
    void armed?.off();
  }
}

// ok: holds the text. lines: holds it with its line breaks joined. differs: holds something else.
const CHECK = `function(text, replace, before) {
  const b = box(this);
  const got = b ? read(b) : null;
  const password = !!b && b.tagName === 'INPUT' && b.type === 'password';
  if (got === null) return {r: 'unchecked', password};
  const want = replace ? text : before + text;
  if (got === want || canon(got) === canon(want)) {
    if (plain(b)) b.dispatchEvent(new Event('change', {bubbles: true}));     // as a person leaving the field would
    return {r: 'ok', now: got, password};
  }
  const joined = s => canon(s).replace(/\\n/g, ' ');
  if (joined(got) === joined(want) || canon(got) === canon(want).replace(/\\n/g, '')) return {r: 'lines', password};
  return {r: 'differs', now: got, same: got === before, password};
}`;

/** The text was typed and read back, but the page changed it before Enter: the Enter is refused. */
const rewritten = (e: unknown): never => {
  if (e instanceof AbuError && e.code === "expect_failed") throw new AbuError(e.code, "the page rewrote the text after it was read back, so Enter wasn't pressed", "unknown", e.data);
  throw e;
};

/** A failed `submit` where abu knows the Enter never reached the page says so: the text is in, unsent. */
const unpressed = (e: unknown): never => {
  if (e instanceof AbuError) throw new AbuError(e.code, e.message, e.applied, { ...(e.data as object), enter: "not_pressed" });
  throw e;
};

export function type(tab: number, session: string, p: P) {
  if (typeof p.text !== "string") fail("bad_request", "input.type needs text");
  const text: string = p.text, replace = p.replace !== false, submit = p.submit === true;
  const hadExpect = p.expect !== undefined, look = observes(p);
  return activating(tab, async (sent) => {
    const fs = await el.frames(tab);
    const t = await el.resolve(tab, p.ref, fs);
    await el.checkExpect(tab, p.expect, t, fs);
    const prep = await el.callOn<{ kind: "plain" | "rich" | "value" | null; password: boolean; before: string }>(tab, t, PREP);
    if (prep.kind === "value") return setValue(tab, session, t, p, sent);
    if (!prep.kind) fail("bad_request", "that element isn't a text field");
    let secret = prep.password; // a password at any point: its value never leaves
    const pt = await el.aim(tab, t).catch((e) => (e instanceof AbuError && e.code === "not_hit" ? null : Promise.reject(e)));
    if (pt) cursor.show(tab, { kind: "type", x: pt.x, y: pt.y });
    const w = await watch(tab);
    const unchecked = () => finish(tab, session, w, { check: "unchecked" }, false, null, look);
    let armed: el.Armed | null = null;
    try {
      const to = pt && (await approach(tab, t, pt));
      armed = await el.arm(tab, session, t, p.expect, { types: [...CLICK_EVENTS, ...KEY_EVENTS], focus: true, typing: true, hovered: Boolean(to) });
      if (to) {
        sent();
        if ((await pressAt(tab, to.x, to.y, clickOptions({}), frameUnder(tab, to.x, to.y))) === "dialog") return await unchecked();
        await pressed(armed, hadExpect).catch((e) => (e instanceof AbuError && e.code === "not_hit" ? false : Promise.reject(e)));
      }
      const focusOf = async (force: boolean) => {
        const r = await el.callOn<{ f: string; password: boolean }>(tab, t, FOCUS, [force]);
        secret ||= r.password;
        return r.f;
      };
      let focus = await focusOf(false);
      if (focus === "out") {
        await el.send(tab, "DOM.focus", { backendNodeId: t.backendNodeId }).catch(() => {});
        focus = await focusOf(true);
      }
      if (focus === "out") fail("not_focused", "couldn't put the focus in that field");
      if (focus === "frame") {
        // the editor's own frame: it must be a same-process frame the policy allows
        const a = await el.callOn(tab, t, "function() { return deepActive(); }", [], false);
        await el.checkOwnedFrame(tab, await el.gate(tab, session, t), { objectId: a.objectId });
      }

      const selectAll = parseKeys("Control+A");
      // right before keys or text go out: they go to the focused frame, which must be allowed too
      const focusGate = async () => el.checkFocusedFrame(tab, await el.gate(tab, session, t));
      const fill = async (how: "insert" | "exec") => {
        await focusGate();
        sent();
        if (focus === "in" && replace && !(await pressKey(tab, selectAll))) return false;
        if (focus === "in") await el.callOn(tab, t, CARET, [replace]);
        await focusGate();
        if (how === "insert") return dispatch(tab, "Input.insertText", { text });
        if (!(await el.callOn(tab, t, `function(text) { if (!${armed!.holds}) return false; document.execCommand('insertText', false, text); return true; }`, [text]))) {
          changedBefore(hadExpect);
        }
        return true;
      };
      if (!(await fill("insert"))) return await unchecked();
      if (focus === "frame") return await unchecked();
      await keysLanded(armed, hadExpect);
      type Got = { r: string; now?: string; same?: boolean; password: boolean };
      let got = await el.callOn<Got>(tab, t, CHECK, [text, replace, prep.before]);
      secret ||= got.password;
      if (got.r === "differs" && got.same && prep.kind === "rich") {
        // Nothing went in: the editor ignores insertText. Its own insert command, once, over what's there again.
        if (!(await fill("exec"))) return await unchecked();
        got = await el.callOn<Got>(tab, t, CHECK, [text, replace, prep.before]);
        secret ||= got.password;
      }
      const result: Record<string, unknown> = { check: got.r };
      if (got.r === "differs" && !secret) result.value = got.now!.slice(0, 4000);
      let form: SubmitWatch | null = null;
      if (submit && got.r === "ok") {
        // The page's handlers may have changed the text since the read-back (the `change` the read-back fires,
        // a debounced `input` handler): Enter goes out only while the field holds what was read. It is read again
        // here, and in the page at the key itself (element.ts, ARM), so no handler runs in between.
        const enter = await (async () => {
          if ((await focusOf(true)) !== "in") fail("not_focused", "typed, but the focus left the field before Enter", "yes");
          await focusGate();
          return el.arm(tab, session, t, { field: p.ref, value: got.now }, { types: KEY_EVENTS, focus: true }).catch(rewritten);
        })().catch(unpressed);
        try {
          form = await watchSubmit(tab, { kind: "field", t });
          sent(); // the Enter: the 5 s for what it opens start here
          if (await pressKey(tab, parseKeys("Enter"))) {
            try {
              await keysLanded(armed, hadExpect);
              await keysLanded(enter, true);
            } catch (e) {
              // either watch may be the one that stopped the key-down itself
              if ([await armed.state(), await enter.state()].some((d) => d?.cut.includes("Enter"))) unpressed(e);
              throw e;
            }
          }
        } finally {
          void enter.off();
        }
      }
      return await finish(tab, session, w, result, false, form, look);
    } finally {
      w.stop();
      void armed?.off();
    }
  });
}

// --- drag ----------------------------------------------------------------------------------------------

/**
 * Presses on `ref`, moves to the drop target (`to`, a ref, or the point `to_x`, `to_y`) and lets go. An HTML
 * drag the page starts is caught (Input.setInterceptDrags) and dropped with its data; a drag the page runs on
 * pointer events gets the moves themselves. Both points must be on screen at once.
 */
export function drag(tab: number, session: string, p: P) {
  const byPoint = p.to === undefined && pointOf(p, "to_x", "to_y") !== null;
  if (!byPoint && p.to === undefined) fail("bad_request", "input.drag needs to (a ref) or to_x and to_y");
  const hadExpect = p.expect !== undefined;
  return activating(tab, async (sent) => {
    const fs = await el.frames(tab);
    const src = await el.resolve(tab, p.ref, fs);
    const dst = byPoint ? null : await el.resolve(tab, p.to, fs);
    await el.checkExpect(tab, p.expect, src, fs);
    let to = dst ? await el.aim(tab, dst) : { x: p.to_x as number, y: p.to_y as number, sx: 0, sy: 0 };
    if (!dst) await el.frameAt(tab, fs, to.x, to.y);
    const from = await approach(tab, src, await el.aim(tab, src));
    if (dst) to = await el.visiblePoint(tab, dst);
    cursor.show(tab, { kind: "drag", x: from.x, y: from.y, to_x: to.x, to_y: to.y });
    const w = await watch(tab);
    let armed: el.Armed | null = null;
    let data: unknown = null;
    const unlisten = onCdpEvent((t, method, params) => {
      if (t === tab && method === "Input.dragIntercepted") data = params.data;
    });
    let down = false;
    const mouse = (type: string, x: number, y: number, extra: object = {}) =>
      dispatch(tab, "Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: down ? 1 : 0, ...extra });
    // Before any input goes out, and again before the drop (the page's dragstart may have changed things):
    // both elements still in their documents and frames allowed, the guards holding, the target still there.
    const check = async (whenSent: boolean) => {
      const now = await el.gate(tab, session, src);
      if (dst) await el.gate(tab, session, dst);
      if (whenSent && !(await el.inFrame(tab, src.frame, `function() { return ${armed!.holds}; }`))) {
        if (hadExpect) fail("expect_failed", "the element or the guarded field changed during the drag; it was let go where it started", "unknown", { guard: "changed" });
        fail("stale_ref", "the element changed during the drag; it was let go where it started: take a new snapshot", "unknown");
      }
      if (dst && !(await el.hits(tab, dst, to.x + to.sx, to.y + to.sy))) {
        fail("not_hit", "the drop target isn't on screen with the element, or something covers it", whenSent ? "unknown" : "no");
      }
      if (!dst) await el.frameAt(tab, now, to.x, to.y);
      return now;
    };
    try {
      armed = await el.arm(tab, session, src, p.expect, { types: ["pointerdown", "mousedown"], hovered: true });
      let now = await check(false);
      await el.send(tab, "Input.setInterceptDrags", { enabled: true });
      sent();
      if (!(await mouse("mouseMoved", from.x, from.y))) return await finish(tab, session, w, { delivered: false });
      down = true;
      if (!(await mouse("mousePressed", from.x, from.y, { clickCount: 1 }))) return await finish(tab, session, w, { delivered: false });
      if (!(await pressed(armed, hadExpect))) return await finish(tab, session, w, { delivered: false });
      for (let i = 1; i <= 8; i++) {
        const x = from.x + ((to.x - from.x) * i) / 8, y = from.y + ((to.y - from.y) * i) / 8;
        await el.frameAt(tab, now, x, y); // every point the pointer passes is in a frame abu may act in
        if (!(await mouse("mouseMoved", x, y))) break;
        await el.sleep(16);
      }
      for (let i = 0; i < 5 && !data; i++) await el.sleep(20);
      now = await check(true);
      if (data) {
        for (const type of ["dragEnter", "dragOver", "drop"]) await el.send(tab, "Input.dispatchDragEvent", { type, x: to.x, y: to.y, data });
      }
      down = false;
      await mouse("mouseReleased", to.x, to.y, { clickCount: 1 });
      const result: Record<string, unknown> = { delivered: true, html_drag: Boolean(data) };
      if (!dst) result.dropped_on = await el.describePoint(tab, to.x, to.y, now).catch(() => null);
      return await finish(tab, session, w, result);
    } finally {
      unlisten();
      if (down) {
        // stopped midway: nothing is dropped, and the press ends where it began
        if (data) void cdp(tab, "Input.dispatchDragEvent", { type: "dragCancel", x: from.x, y: from.y, data }).catch(() => {});
        void cdp(tab, "Input.dispatchMouseEvent", { type: "mouseReleased", x: from.x, y: from.y, button: "left", buttons: 0, clickCount: 1 }).catch(() => {});
      }
      void cdp(tab, "Input.setInterceptDrags", { enabled: false }).catch(() => {});
      w.stop();
      void armed?.off();
    }
  });
}

// --- scroll, select, hover, files ------------------------------------------------------------------------

const OFFSETS = `function() {
  let s = scrollX + scrollY;
  for (let n = this; n; n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null) s += n.scrollTop + n.scrollLeft;
  return s;
}`;

export function scroll(tab: number, session: string, p: P) {
  if (!["down", "up", "left", "right"].includes(p.direction)) fail("bad_request", "direction must be \"down\", \"up\", \"left\" or \"right\"");
  const sideways = p.direction === "left" || p.direction === "right";
  const amount = p.amount ?? 0.9;
  if (typeof amount !== "number" || !(amount > 0 && amount <= 10)) fail("bad_request", "amount must be a number of viewports, above 0 and at most 10");
  const at = p.ref === undefined ? pointOf(p) : null;
  if (p.ref !== undefined && (p.x !== undefined || p.y !== undefined)) fail("bad_request", "give ref or x, y, not both");
  return acting(async (sent) => {
    const fs = await el.frames(tab);
    const main = el.mainFrame(fs);
    let x: number, y: number, h: number, wd: number;
    let offsets: () => Promise<number>;
    const t = p.ref !== undefined ? await el.resolve(tab, p.ref, fs) : null;
    await el.checkExpect(tab, p.expect, t, fs);
    if (t) {
      ({ x, y, h, w: wd } = await el.aim(tab, t));
      offsets = () => el.callOn<number>(tab, t, OFFSETS);
    } else {
      // the wheel goes where the pointer is: the viewport's centre, or the point given (a map, a canvas)
      const vp = (await el.send(tab, "Page.getLayoutMetrics")).cssVisualViewport;
      [x, y, h, wd] = [at?.x ?? vp.clientWidth / 2, at?.y ?? vp.clientHeight / 2, vp.clientHeight, vp.clientWidth];
      offsets = () => el.inFrame<number>(tab, main, `function() {
        const e = document.elementFromPoint(${x}, ${y}) || document.documentElement;
        return (${OFFSETS}).call(e);
      }`);
    }
    const before = await offsets();
    cursor.show(tab, { kind: "scroll", x, y, dir: p.direction });
    const w = await watch(tab);
    let armed: el.Armed | null = null;
    let hit: el.Hit | null = null;
    try {
      if (t) armed = await el.arm(tab, session, t, p.expect, { types: ["wheel"] });
      else {
        const now = await el.gate(tab, session);
        const { frame, backendNodeId } = await el.frameAt(tab, now, x, y); // the wheel goes to whatever frame is under the pointer
        if (at) hit = await el.describe(tab, frame, backendNodeId);
        await el.checkExpect(tab, p.expect, null, now);
      }
      sent();
      const sign = p.direction === "down" || p.direction === "right" ? 1 : -1;
      const delta = Math.round(sign * amount * (sideways ? wd : h));
      await dispatch(tab, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: sideways ? delta : 0, deltaY: sideways ? 0 : delta });
      if (armed) el.delivered(await armed.state(), p.expect !== undefined);
      const settled = await settle(tab, w);
      // Wheel scrolling is animated: read until the offsets hold still for 200 ms (at most 2 s).
      let after = await offsets().catch(() => NaN);
      for (let still = 0, i = 0; still < 2 && i < 20; i++) {
        await el.sleep(100);
        const now = await offsets().catch(() => NaN);
        still = now === after ? still + 1 : 0;
        after = now;
      }
      const out: Record<string, unknown> = { moved: after !== before };
      if (at) out.hit = hit;
      return { ...out, observation: await observe(session, tab, settled), untrusted: true };
    } finally {
      w.stop();
      void armed?.off();
    }
  });
}

const SELECT = (holds: string) => `function(values) {
  if (!${holds}) return {changed: true};
  if (this.tagName !== 'SELECT') return {error: 'not_select'};
  const opts = [...this.options], pick = [], missing = [];
  for (const v of values) {
    const o = opts.find(o => o.value === v) || opts.find(o => o.label.trim() === v.trim() || o.text.trim() === v.trim());
    o ? pick.push(o) : missing.push(v);
  }
  if (missing.length) return {missing, options: opts.slice(0, 30).map(o => o.value === o.label ? o.label : {label: o.label, value: o.value}), count: opts.length};
  if (!this.multiple && pick.length !== 1) return {error: 'single'};
  if (this.multiple) opts.forEach(o => { o.selected = pick.includes(o); });
  else pick[0].selected = true;
  this.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
  this.dispatchEvent(new Event('change', {bubbles: true}));
  return {selected: [...this.selectedOptions].map(o => o.label)};
}`;

export function select(tab: number, session: string, p: P) {
  if (!Array.isArray(p.values) || !p.values.every((v: unknown) => typeof v === "string")) fail("bad_request", "values must be a list of option values or labels");
  return acting(async (sent) => {
    const fs = await el.frames(tab);
    const t = await el.resolve(tab, p.ref, fs);
    await el.checkExpect(tab, p.expect, t, fs);
    const w = await watch(tab);
    let armed: el.Armed | null = null;
    try {
      armed = await el.arm(tab, session, t, p.expect, { types: [] });
      sent();
      const r = await el.callOn(tab, t, SELECT(armed.holds), [p.values]);
      if (r.changed) changedBefore(p.expect !== undefined);
      if (r.error === "not_select") fail("bad_request", "input.select works on <select> elements only", "no");
      if (r.error === "single") fail("bad_request", "that select takes exactly one value", "no");
      if (r.missing) {
        // the options there are (the first 30), so the next try can pick one
        const data: Record<string, unknown> = { missing: r.missing, options: r.options, untrusted: true };
        if (r.count > r.options.length) data.more_options = r.count - r.options.length;
        fail("bad_request", "no option matches one of the values: options lists the ones there are", "no", data);
      }
      return await finish(tab, session, w, { selected: r.selected });
    } finally {
      w.stop();
      void armed?.off();
    }
  });
}

/** Moves the pointer over `ref`, or to the point (x, y), reporting what is there (`hit`). */
export function hover(tab: number, session: string, p: P) {
  const at = p.ref === undefined ? pointOf(p) : null;
  return acting(async (sent) => {
    const fs = await el.frames(tab);
    const pointed = at ? await targetAt(tab, at.x, at.y, fs) : null;
    const t = pointed ? pointed.t : await el.resolve(tab, p.ref, fs);
    await el.checkExpect(tab, p.expect, at ? null : t, fs);
    const { x, y } = at ?? (await el.aim(tab, t));
    cursor.show(tab, { kind: "hover", x, y });
    const w = await watch(tab);
    let armed: el.Armed | null = null;
    try {
      armed = await el.arm(tab, session, t, p.expect, { types: [] });
      sent();
      await dispatch(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      return await finish(tab, session, w, pointed ? { hit: pointed.hit } : {});
    } finally {
      w.stop();
      void armed?.off();
    }
  });
}

export async function setFiles(tab: number, session: string, p: P) {
  const paths: string[] = p.paths;
  if (!Array.isArray(paths) || !paths.length || !paths.every((x) => typeof x === "string")) fail("bad_request", "files.set needs paths");
  // With the browser's file access on, it reads the files itself from their paths (no size limit). Otherwise the
  // host sends their contents (upload.ts); `via: "bytes"` asks for that even when the browser could.
  const direct = p.via !== "bytes" && (await chrome.extension.isAllowedFileSchemeAccess());
  const plan = direct ? undefined : await upload.checkPlan(p.upload);
  return acting(async (sent) => {
    const fs = await el.frames(tab);
    const c = p.chooser !== undefined ? chooser(String(p.chooser), tab) : null;
    if (c && !c.multiple && paths.length > 1) fail("bad_request", "that file chooser takes one file");
    const t = c ? null : await el.resolve(tab, p.ref, fs);
    const w = await watch(tab);
    try {
      const now = await el.gate(tab, session, t);
      let target = t;
      if (c) {
        const f = now.get(c.frameId) ?? fail("stale_ref", "that file chooser isn't open any more");
        if (!el.frameAllowed(f, now)) fail("blocked_site", "the file chooser's frame is blocked by the site lists");
        target = { frameId: f.id, loaderId: f.loaderId, backendNodeId: c.backendNodeId, frame: f } as el.Target;
      }
      if (plan) {
        // Nothing is sent before every piece has arrived: then the page must still be the one the input was in.
        const recheck = async () => {
          if (c) chooser(String(p.chooser), tab); // a newer chooser in the tab ends this one
          const again = await el.gate(tab, session, t);
          const f = again.get(target!.frameId);
          if (!f || f.loaderId !== target!.loaderId || !el.frameAllowed(f, again)) fail("stale_ref", "the page changed while the file was being sent");
        };
        await upload.attach(tab, target!, plan, recheck, sent);
      } else {
        await el.send(tab, "DOM.setFileInputFiles", { files: paths, backendNodeId: c ? c.backendNodeId : t!.backendNodeId }).catch((e) => {
          if (e.code === "dialog_open" || e.code === "timeout") throw e;
          fail(c ? "stale_ref" : "bad_request", c ? "that file chooser isn't open any more" : "that element isn't a file input");
        });
        sent();
      }
      if (c) dropChooser(String(p.chooser));
      return await finish(tab, session, w, { files: paths.map((x) => x.split("/").pop()) });
    } finally {
      w.stop();
    }
  });
}
