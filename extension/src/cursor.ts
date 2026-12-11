/**
 * The agent's cursor (docs/architecture.md, Cursor): what a person watching the browser sees while an agent
 * acts. An arrow glides to each point abu sends input to, a ring marks a press (a diamond for the right button,
 * two rings for a double click), a drag grabs and lets go, and a scroll pulses its way. The arrow alone says an
 * agent is at work: it carries no name.
 *
 * Drawing is fire-and-forget and never on the input's path: its commands go straight to chrome.debugger with a
 * short timeout of their own (cdp() would reset the attachment on a timeout) and every failure is dropped. It
 * lives in its own isolated world in the top frame, in a popover (the top layer: above modal dialogs and
 * fullscreen) that is aria-hidden and pointer-events: none, so snapshots and hit tests pass through it; the
 * settle observer skips it (observe.ts), and page.screenshot hides it while it captures.
 */
import { generation, onCdpEvent, openDialog } from "./debugger";
import { getPolicy } from "./policy";

export type Act =
  | { kind: "click"; x: number; y: number; button?: string; count?: number }
  | { kind: "hover" | "type"; x: number; y: number }
  | { kind: "drag"; x: number; y: number; to_x: number; to_y: number }
  | { kind: "scroll"; x: number; y: number; dir: "up" | "down" | "left" | "right" };

type Paint = Act | { kind: "hide" } | { kind: "show" };

/** The cursor's world per tab: made for the top document of one attachment, dropped when either changes. */
const worlds = new Map<number, { gen: number; ctx: Promise<number> }>();
/** Where the cursor was last sent in each tab: a new document's cursor glides on from there. */
const last = new Map<number, { x: number; y: number }>();
// A context id of another document can name a context of the next one (a new renderer counts from 1 again):
// the world is marked with this, and code that doesn't find the mark asks for a fresh world.
const MARK = crypto.randomUUID();

chrome.tabs.onRemoved.addListener((tab) => {
  worlds.delete(tab);
  last.delete(tab);
});
onCdpEvent((tab, method, p) => {
  if (method === "Page.frameNavigated" && !p.frame?.parentId) worlds.delete(tab);
});

// Off by config, and never while a JS dialog freezes the page: its renderer would only queue the drawing.
const on = (tab: number) => getPolicy()?.cursor === true && !openDialog(tab);

/** One DevTools command that gives up after `ms` and leaves the attachment alone whatever happens. */
function quick<T = any>(tab: number, method: string, params: object, ms = 1000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    chrome.debugger.sendCommand({ tabId: tab }, method, params) as Promise<T>,
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("slow")), ms))),
  ]).finally(() => clearTimeout(timer));
}

function world(tab: number, fresh: boolean): Promise<number> {
  const w = worlds.get(tab);
  if (w && !fresh && w.gen === generation(tab)) return w.ctx;
  const ctx = (async () => {
    const top = (await quick(tab, "Page.getFrameTree", {})).frameTree.frame.id;
    const id = (await quick(tab, "Page.createIsolatedWorld", { frameId: top, worldName: "abu-cursor" })).executionContextId;
    await quick(tab, "Runtime.evaluate", { expression: `globalThis.__abuCursorMark = ${JSON.stringify(MARK)}`, contextId: id });
    return id as number;
  })();
  worlds.set(tab, { gen: generation(tab), ctx });
  ctx.catch(() => worlds.get(tab)?.ctx === ctx && worlds.delete(tab));
  return ctx;
}

/** Runs the painter in the cursor's world (a fresh one when the document changed); undefined if it couldn't. */
async function paint(tab: number, what: Paint, from: { x: number; y: number } | null, ms = 1000): Promise<unknown> {
  const expression = `globalThis.__abuCursorMark === ${JSON.stringify(MARK)} ? (${painter})(${JSON.stringify(what)}, ${JSON.stringify(from)}) : "elsewhere"`;
  for (const fresh of [false, true]) {
    try {
      const contextId = await world(tab, fresh);
      const r = await quick(tab, "Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true }, ms);
      if (r.exceptionDetails) return undefined;
      if (r.result?.value !== "elsewhere") return r.result?.value;
    } catch (e) {
      if (e instanceof Error && e.message === "slow") return undefined;
    }
  }
  return undefined;
}

/** Shows `act` in the tab, if the cursor is on. Never waits, never throws. */
export function show(tab: number, act: Act) {
  if (!on(tab)) return;
  const from = last.get(tab) ?? null;
  last.set(tab, act.kind === "drag" ? { x: act.to_x, y: act.to_y } : { x: act.x, y: act.y });
  void paint(tab, act, from).catch(() => {});
}

/** Runs `capture` with the cursor out of the picture (at most 300 ms is spent hiding it; it shows again after). */
export async function hiddenDuring<T>(tab: number, capture: () => Promise<T>): Promise<T> {
  const hid = on(tab) && (await paint(tab, { kind: "hide" }, null, 300).catch(() => undefined)) === true;
  try {
    return await capture();
  } finally {
    if (hid) void paint(tab, { kind: "show" }, null).catch(() => {});
  }
}


/**
 * Runs in the page (the cursor's isolated world), stringified: it may use nothing from outside itself. The first
 * call in a document builds the cursor with DOM calls only (no markup, no <style>: CSP and Trusted Types allow it)
 * and installs its renderer on globalThis.__abuCursor; each call then glides the cursor to the action's point
 * and plays the action effect (rings, caret, chevrons) with Web Animations. None of it changes an attribute the
 * page could see.
 */
function painter(a: Paint, from: { x: number; y: number } | null): unknown {
  const INK = "#4D62CC"; // the cursor's colour: Auren cobalt, the mascot's body blue turned toward indigo, away from link blue
  const HALO = "rgba(255,255,255,.92)";
  const SVG = "http://www.w3.org/2000/svg";
  const g = globalThis as any;
  const css = (e: HTMLElement | SVGElement, props: Record<string, string>, important = false) => {
    for (const [k, v] of Object.entries(props)) e.style.setProperty(k, v, important ? "important" : "");
    return e;
  };
  const div = (parent: Node, props: Record<string, string>) => {
    const d = document.createElement("div");
    parent.appendChild(css(d, { position: "absolute", left: "0", top: "0", ...props }));
    return d;
  };
  const svg = (parent: Node, w: number, h: number, props: Record<string, string>, x = 0, y = 0) => {
    const s = document.createElementNS(SVG, "svg");
    s.setAttribute("width", String(w));
    s.setAttribute("height", String(h));
    s.setAttribute("viewBox", `${x} ${y} ${w} ${h}`);
    parent.appendChild(css(s, { position: "absolute", overflow: "visible", ...props }));
    return s;
  };
  const shape = (parent: Element, tagName: string, attrs: Record<string, string>) => {
    const e = document.createElementNS(SVG, tagName);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    parent.appendChild(e);
    return e;
  };

  let s = g.__abuCursor;
  if (a.kind === "hide" || a.kind === "show") {
    if (!s || !s.host.isConnected) {
      // drawn by a world abu lost (its worker restarted): nothing can move it any more
      for (const old of document.querySelectorAll("[abu-cursor]")) old.remove();
      return false;
    }
    s.stage.style.display = a.kind === "hide" ? "none" : "";
    if (a.kind === "show") return true;
    // one frame for the change to be drawn, but never long
    return new Promise((done) => {
      requestAnimationFrame(() => done(true));
      setTimeout(() => done(true), 100);
    });
  }
  if (!s || !s.host.isConnected) s = g.__abuCursor = install();

  /**
   * Builds the cursor and its renderer, once per document. Moves use Web Animations (WAAPI) so the arrow
   * glides smoothly to each point without a custom physics or requestAnimationFrame loop.
   */
  function install() {
    type Pt = { x: number; y: number };

    for (const old of document.querySelectorAll("[abu-cursor]")) old.remove();
    const host = document.createElement("div");
    host.setAttribute("abu-cursor", "");
    host.setAttribute("aria-hidden", "true");
    host.setAttribute("popover", "manual");
    host.inert = true;
    css(host, {
      all: "initial", display: "block", position: "fixed", inset: "0", width: "auto", height: "auto", margin: "0",
      padding: "0", border: "0", background: "transparent", overflow: "visible", "pointer-events": "none",
      "z-index": "2147483647", contain: "strict", "max-width": "none", "max-height": "none",
    }, true);
    const root = host.attachShadow({ mode: "closed" });
    const stage = div(root, { inset: "0", overflow: "hidden", "pointer-events": "none" });
    const fx = div(stage, { inset: "0" });
    const cur = div(stage, {
      "will-change": "transform, opacity",
      transform: "translate(-200px, -200px)",
      opacity: "0",
      transition: "opacity 220ms ease",
    });
    const grab = div(cur, { width: "26px", height: "26px", margin: "-13px 0 0 -13px", "border-radius": "50%",
      background: INK, opacity: "0", "box-shadow": `0 0 0 1.5px ${HALO}` });
    const press = div(cur, { "transform-origin": "0 0" });
    // Rounded navigation arrow, tip at (0, 0) pointing up-left, with white halo and soft shadow.
    const arrow = svg(press, 23, 24, { left: "-5px", top: "-5px", filter: "drop-shadow(0 1.2px 1.6px rgba(0,0,0,.3))" }, -5, -5);
    const ARROW = "M1.96 -0.08 L13.13 3.94 C15.35 4.74 15.33 5.85 13.09 6.59 L9.63 7.73 C8.8 8.01 8.01 8.8 7.73 9.63 " +
      "L6.59 13.09 C5.85 15.33 4.74 15.35 3.94 13.13 L-0.08 1.96 C-0.74 0.11 0.11 -0.74 1.96 -0.08 Z";
    shape(arrow, "path", { d: ARROW, fill: "#fff", stroke: "#fff", "stroke-width": "3", "stroke-linejoin": "round" });
    shape(arrow, "path", { d: ARROW, fill: INK });
    const reshow = () => {
      // last in the top layer: above a modal dialog or a fullscreen element that came after it
      try {
        if (host.matches(":popover-open")) host.hidePopover();
        host.showPopover();
      } catch {}
    };
    document.addEventListener("fullscreenchange", reshow);
    document.documentElement.appendChild(host); // the one change the page's own observers can see

    let pos: Pt | null = null;
    let anim: Animation | null = null;
    let pending: (() => void) | null = null;
    let idle = 0;

    const arrive = () => {
      const f = pending;
      pending = null;
      try { f?.(); } catch {}
    };
    const rest = () => {
      clearTimeout(idle);
      idle = setTimeout(() => { cur.style.opacity = "0"; }, 15000);
    };
    const go = (to: Pt, then: () => void, start: Pt = to) => {
      clearTimeout(idle);
      arrive();
      if (anim) { anim.onfinish = null; anim.cancel(); anim = null; }
      pos ??= start;
      const fromT = `translate(${pos.x}px, ${pos.y}px)`;
      const toT = `translate(${to.x}px, ${to.y}px)`;
      const d = Math.hypot(to.x - pos.x, to.y - pos.y);
      pos = to;
      cur.style.opacity = "1";
      if (d < 0.5) {
        cur.style.transform = toT;
        then();
        rest();
        return;
      }
      cur.style.transform = fromT;
      pending = then;
      const duration = Math.round(Math.min(360, Math.max(160, 140 + d * 0.25)));
      anim = cur.animate([{ transform: fromT }, { transform: toT }], {
        duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards",
      });
      anim.onfinish = () => {
        cur.style.transform = toT;
        anim?.cancel();
        anim = null;
        arrive();
        rest();
      };
    };
    return { host, stage, fx, cur, grab, press, reshow, go, seq: 0 };
  }

  // --- the action ---
  s.stage.style.display = ""; // a screenshot's hide that came back too late is never undone otherwise
  s.reshow();
  const seq = ++s.seq;
  const end = a.kind === "drag" ? { x: a.to_x, y: a.to_y } : { x: a.x, y: a.y };
  // new here: in from where the last page left it, or from up and to the left
  const start = from ?? { x: a.x - 70, y: a.y - 56 };

  const once = (e: HTMLElement | SVGElement, k: Keyframe[], o: KeyframeAnimationOptions) => {
    const an = e.animate(k, { fill: "both", ...o });
    an.onfinish = an.oncancel = () => e.remove();
  };
  const press = (at: number) =>
    s.press.animate([{ transform: "scale(1)" }, { transform: "scale(.8)", offset: 90 / 230 }, { transform: "scale(1)" }],
      { duration: 230, delay: at, easing: "ease-out" });
  const ring = (x: number, y: number, at: number, diamond = false, size = 38) => {
    const r = div(s.fx, { left: `${x}px`, top: `${y}px`, width: `${size}px`, height: `${size}px`, margin: `${-size / 2}px 0 0 ${-size / 2}px`,
      "box-sizing": "border-box", border: `2.5px solid ${INK}`, "border-radius": diamond ? "7px" : "50%",
      "box-shadow": `0 0 0 1px ${HALO}, inset 0 0 0 1px ${HALO}`, opacity: "0" });
    const turn = diamond ? " rotate(45deg)" : "";
    once(r, [{ opacity: 0, transform: `scale(.2)${turn}` }, { opacity: 1, transform: `scale(.34)${turn}`, offset: 0.06 },
      { opacity: 0, transform: `scale(1.3)${turn}` }], { duration: 560, delay: at, easing: "cubic-bezier(.2,.7,.3,1)" });
  };

  // each effect runs when the cursor gets to the point (or at once, if the next action comes first)
  if (a.kind === "click") {
    s.go(end, () => {
      const n = Math.max(1, Math.min(3, a.count ?? 1));
      for (let i = 0; i < n; i++) {
        press(i * 120);
        ring(a.x, a.y, i * 120, a.button === "right", i ? 30 : 38);
      }
      if (a.button === "middle") ring(a.x, a.y, 60, false, 22);
    }, start);
  } else if (a.kind === "hover") {
    s.go(end, () => {
      const h = div(s.fx, { left: `${a.x}px`, top: `${a.y}px`, width: "44px", height: "44px", margin: "-22px 0 0 -22px", "border-radius": "50%",
        background: INK, opacity: "0" });
      once(h, [{ opacity: 0, transform: "scale(.3)" }, { opacity: 0.22, transform: "scale(.7)", offset: 0.3 }, { opacity: 0, transform: "scale(1.15)" }],
        { duration: 650, easing: "ease-out" });
    }, start);
  } else if (a.kind === "type") {
    s.go(end, () => {
      press(0);
      ring(a.x, a.y, 0);
      // a caret beside the tip, blinking: keys are going in
      const c = div(s.fx, { left: `${a.x - 9}px`, top: `${a.y - 9}px`, width: "2.5px", height: "18px", "border-radius": "1px", background: INK,
        "box-shadow": `0 0 0 1px ${HALO}`, opacity: "0" });
      once(c, [0, 1, 1, 0, 1, 1, 0, 1, 1, 0].map((o) => ({ opacity: o })), { duration: 1300, delay: 120, easing: "steps(1, end)" });
    }, start);
  } else if (a.kind === "drag") {
    // press at the start, carry it over holding the button, let go at the end
    const hold = () => {
      s.press.animate([{ transform: "scale(1)" }, { transform: "scale(.8)" }], { duration: 90, fill: "forwards", easing: "ease-out" });
      s.grab.animate([{ opacity: 0, transform: "scale(.3)" }, { opacity: 0.3, transform: "scale(1)" }], { duration: 160, fill: "forwards", easing: "ease-out" });
    };
    const letGo = () => {
      for (const e of [s.press, s.grab]) e.getAnimations().forEach((x: Animation) => x.cancel());
      s.press.animate([{ transform: "scale(.8)" }, { transform: "scale(1)" }], { duration: 140, easing: "ease-out" });
      s.grab.animate([{ opacity: 0.3, transform: "scale(1)" }, { opacity: 0, transform: "scale(.3)" }], { duration: 160, easing: "ease-in" });
    };
    s.go({ x: a.x, y: a.y }, () => {
      hold();
      setTimeout(() => {
        if (s.seq !== seq) return letGo(); // the next action came first
        s.go(end, () => {
          letGo();
          ring(a.to_x, a.to_y, 0, false, 34);
        });
      }, 90);
    }, start);
  } else if (a.kind === "scroll") {
    s.go(end, () => {
      // two chevrons running the way the page goes
      const fwd = a.dir === "down" || a.dir === "right", side = a.dir === "left" || a.dir === "right";
      for (let i = 0; i < 2; i++) {
        const [w, h] = side ? [12, 22] : [22, 12];
        const at = side ? { left: `${a.x + (fwd ? 26 : -38)}px`, top: `${a.y - 11}px` } : { left: `${a.x - 11}px`, top: `${a.y + (fwd ? 26 : -38)}px` };
        const v = svg(s.fx, w, h, { ...at, opacity: "0" });
        const pts = side ? (fwd ? "3,3 9,11 3,19" : "9,3 3,11 9,19") : fwd ? "3,3 11,9 19,3" : "3,9 11,3 19,9";
        shape(v, "polyline", { points: pts, fill: "none", stroke: "#fff", "stroke-width": "5", "stroke-linecap": "round", "stroke-linejoin": "round" });
        shape(v, "polyline", { points: pts, fill: "none", stroke: INK, "stroke-width": "2.6", "stroke-linecap": "round", "stroke-linejoin": "round" });
        const d = fwd ? 16 : -16, move = (k: number) => (side ? `translateX(${d * k}px)` : `translateY(${d * k}px)`);
        once(v, [{ opacity: 0, transform: move(0) }, { opacity: 1, transform: move(0.35), offset: 0.3 },
          { opacity: 0, transform: move(1) }], { duration: 520, delay: i * 130, easing: "ease-out" });
      }
    }, start);
  }
  return true;
}
