/**
 * The agent's cursor (docs/architecture.md, Cursor): what a person watching the browser sees while an agent
 * acts. An arrow glides to each point abu sends input to, a ring marks a press (a diamond for the right button,
 * two rings for a double click), a drag grabs and lets go, a scroll pulses its way, and a tag shows the session.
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
async function paint(tab: number, what: Paint, from: { x: number; y: number } | null, label: string, ms = 1000): Promise<unknown> {
  const expression = `globalThis.__abuCursorMark === ${JSON.stringify(MARK)} ? (${painter})(${JSON.stringify(what)}, ${JSON.stringify(from)}, ${JSON.stringify(label)}) : "elsewhere"`;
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

const tag = (session: string) => (session.length > 24 ? session.slice(0, 23) + "…" : session);

/** Shows `act` in the tab, if the cursor is on. Never waits, never throws. */
export function show(tab: number, session: string, act: Act) {
  if (!on(tab)) return;
  const from = last.get(tab) ?? null;
  last.set(tab, act.kind === "drag" ? { x: act.to_x, y: act.to_y } : { x: act.x, y: act.y });
  void paint(tab, act, from, tag(session)).catch(() => {});
}

/** Runs `capture` with the cursor out of the picture (at most 300 ms is spent hiding it; it shows again after). */
export async function hiddenDuring<T>(tab: number, capture: () => Promise<T>): Promise<T> {
  const hid = on(tab) && (await paint(tab, { kind: "hide" }, null, "", 300).catch(() => undefined)) === true;
  try {
    return await capture();
  } finally {
    if (hid) void paint(tab, { kind: "show" }, null, "").catch(() => {});
  }
}


/**
 * Runs in the page (the cursor's isolated world), stringified: it may use nothing from outside itself. The first
 * call in a document builds the cursor with DOM calls only (no markup, no <style>: CSP and Trusted Types allow it)
 * and installs its renderer on globalThis.__abuCursor; each call then sends the cursor to the action's point and
 * shows the action once it gets there. The arrow moves on springs, stepped by a frame loop of its own that stops
 * when everything has settled; the effects (rings, caret, chevrons) are Web Animations on elements of their own.
 * None of it changes an attribute the page could see.
 */
function painter(a: Paint, from: { x: number; y: number } | null, label: string): unknown {
  const INK = "#D97757"; // the cursor's colour (Claude orange)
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
   * Builds the cursor and its renderer, once per document.
   *
   * Motion and arrow shape adapted from Open Browser Use (github.com/ifuryst/open-browser-use), MIT License,
   * Copyright (c) 2026 Leo. A long move follows the best of a few curved bezier paths (direct or with an arc to
   * one side, scored for length, turning and staying on screen) with the arrow turned along it and narrowed by
   * its speed; a short move "scoots" straight there, tilting and squashing a little. Appearing and fading grow
   * and sharpen it from a small blur, and after each move it wiggles briefly. Unlike OBU's (which pivots on the
   * arrow's middle), this arrow pivots on its tip, so the tip stays on the path and lands exactly on the point.
   */
  function install() {
    type Pt = { x: number; y: number };
    type Spring = { damping: number; response: number; force: number; sim: number; script: number; target: number; value: number; velocity: number };
    type Params = { damping: number; response: number };
    type Seg = { c1: Pt; c2: Pt; end: Pt };
    type Path = { start: Pt; end: Pt; arc: boolean; segments: Seg[] };
    type Motion =
      | { mode: "bezier"; path: Path; progress: Spring }
      | { mode: "scoot"; start: Pt; end: Pt; axis: number; tilt: number; progress: Spring };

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
    // cur sits on the point (translate only, so the tag stays upright); tip turns, stretches, grows and blurs
    // the arrow about the point; press is the click's squeeze, on top of whatever tip is doing
    const cur = div(stage, { "will-change": "transform, opacity", transform: "translate(-200px, -200px)", opacity: "0" });
    // the grab: a soft disc under the tip while a drag holds the button
    const grab = div(cur, { width: "26px", height: "26px", margin: "-13px 0 0 -13px", "border-radius": "50%",
      background: INK, opacity: "0", "box-shadow": `0 0 0 1.5px ${HALO}` });
    const tip = div(cur, { "transform-origin": "0 0", "will-change": "transform, filter" });
    const press = div(tip, { "transform-origin": "0 0" });
    // OBU's rounded navigation arrow (its 23x24 image, traced), drawn as it stands at rest: tip at (0, 0) on the
    // point, pointing up and to the left, symmetric about the diagonal; a white outline and a soft shadow
    const arrow = svg(press, 23, 24, { left: "-5px", top: "-5px", filter: "drop-shadow(0 1.2px 1.6px rgba(0,0,0,.3))" }, -5, -5);
    const ARROW = "M1.96 -0.08 L13.13 3.94 C15.35 4.74 15.33 5.85 13.09 6.59 L9.63 7.73 C8.8 8.01 8.01 8.8 7.73 9.63 " +
      "L6.59 13.09 C5.85 15.33 4.74 15.35 3.94 13.13 L-0.08 1.96 C-0.74 0.11 0.11 -0.74 1.96 -0.08 Z";
    shape(arrow, "path", { d: ARROW, fill: "#fff", stroke: "#fff", "stroke-width": "3", "stroke-linejoin": "round" });
    shape(arrow, "path", { d: ARROW, fill: INK });
    const name = div(cur, {
      left: "15px", top: "21px", display: "flex", "align-items": "center", gap: "5px", "white-space": "nowrap",
      padding: "3px 7px 3px 6px", "border-radius": "3px 9px 9px 9px", background: INK, color: "#fff",
      font: "600 11px/14px ui-monospace, 'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace",
      "letter-spacing": ".01em", "box-shadow": `0 0 0 1px ${HALO}, 0 3px 10px rgba(0,0,0,.28)`, "-webkit-font-smoothing": "antialiased",
    });
    const dot = document.createElement("span");
    css(dot, { width: "5px", height: "5px", "border-radius": "50%", background: "#fff", display: "block", flex: "none" });
    const text = document.createElement("span");
    name.append(dot, text);
    const reshow = () => {
      // last in the top layer: above a modal dialog or a fullscreen element that came after it
      try {
        if (host.matches(":popover-open")) host.hidePopover();
        host.showPopover();
      } catch {}
    };
    document.addEventListener("fullscreenchange", reshow);
    document.documentElement.appendChild(host); // the one change the page's own observers can see

    // --- tuning (OBU's) ---
    const BASE_ROTATION = 316; // -44deg: the turn at rest, which IMAGE_ROTATION undoes so the arrow stands as drawn
    const IMAGE_ROTATION = 44;
    const MIN_FRAME = 1 / 60;
    const STEP = 1 / 240; // the springs' integration step
    const MAX_LAG = 1;
    const SETTLE_EPSILON = 0.06;
    const ARRIVAL_DISTANCE = 0.85;
    const ARRIVAL_VELOCITY = 12;
    const ARRIVE_EARLY = 3; // the action shows when the tip is this close (px): when it looks there, not when it settles
    const SHORT_DISTANCE = 196;
    const SCOOT_ROTATION_LIMIT = 70;
    const SCOOT_STRETCH_MIX = 0.15;
    const VISIBILITY_SCALE_MIN = 0.4;
    const VISIBILITY_BLUR_MAX = 5;
    const THINK_DURATION = 1.41;
    const THINK_PERIOD = 0.66;
    const THINK_DEGREES = 12.5;
    const PATH = { arcFlow: 0.5783555327868779, arcSize: 0.2765523188064277, boundsMargin: 20, clickAngle: -44, endpointHandle: 0.15,
      startHandle: 0.41960295031576633, candidates: 20 };
    const POSITION: Params = { damping: 0.9, response: 0.19 };
    const STRETCH: Params = { damping: 0.85, response: 0.2 };
    const VISIBILITY: Params = { damping: 0.86, response: 0.42 };
    const SCOOT_PROGRESS: Params = { damping: 0.94, response: 0.19 };
    const ROTATION: Params = { damping: 0.9, response: 0.12 };
    const SCOOT_ROTATION: Params = { damping: 0.82, response: 0.055 };
    const SCOOT_STRETCH: Params = { damping: 0.86, response: 0.12 };

    // --- geometry ---
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
    const lerp = (p: number, q: number, t: number) => p + (q - p) * t;
    const round = (v: number) => Math.round(v * 1000) / 1000;
    const dist = (p: Pt, q: Pt) => Math.hypot(q.x - p.x, q.y - p.y);
    const unit = (v: Pt) => {
      const l = Math.hypot(v.x, v.y);
      return l < 0.001 ? { x: 1, y: 0 } : { x: v.x / l, y: v.y / l };
    };
    const normDeg = (d: number) => ((d % 360) + 360) % 360;
    const shortest = (f: number, t: number, turn = 360) => {
      let d = t - f;
      while (d > turn / 2) d -= turn;
      while (d < -turn / 2) d += turn;
      return d;
    };
    const fromDegrees = (d: number) => ({ x: Math.sin((d * Math.PI) / 180), y: -Math.cos((d * Math.PI) / 180) });
    const cubic = (p: Pt, s: Seg, t: number) => {
      const u = 1 - t;
      const [k0, k1, k2, k3] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
      return { x: p.x * k0 + s.c1.x * k1 + s.c2.x * k2 + s.end.x * k3, y: p.y * k0 + s.c1.y * k1 + s.c2.y * k2 + s.end.y * k3 };
    };
    const tangent = (p: Pt, s: Seg, t: number) => {
      const u = 1 - t;
      return {
        x: 3 * u * u * (s.c1.x - p.x) + 6 * u * t * (s.c2.x - s.c1.x) + 3 * t * t * (s.end.x - s.c2.x),
        y: 3 * u * u * (s.c1.y - p.y) + 6 * u * t * (s.c2.y - s.c1.y) + 3 * t * t * (s.end.y - s.c2.y),
      };
    };
    const angleOf = (t: Pt) => (Math.hypot(t.x, t.y) < 0.001 ? BASE_ROTATION : normDeg((Math.atan2(t.y, t.x) * 180) / Math.PI + 90));

    // --- springs: a damped spring integrated at a fixed step, so a late frame catches up instead of jumping ---
    const spring = (value: number, p: Params, target = value): Spring =>
      ({ damping: p.damping, response: p.response, force: 0, sim: 0, script: 0, target, value, velocity: 0 });
    const reset = (s: Spring, v: number) => Object.assign(s, { force: 0, sim: 0, script: 0, target: v, value: v, velocity: 0 });
    const atRest = (s: Spring) => {
      if (Math.max(s.velocity ** 2, s.force ** 2) > SETTLE_EPSILON ** 2) return false;
      const w = s.target * 0.01, d = s.target - s.value;
      return w === 0 || d * d <= w * w;
    };
    const settled = (s: Spring) => s.value === s.target && atRest(s);
    const step = (s: Spring, dt: number) => {
      const stiffness = Math.min((Math.PI * 2) ** 2 / Math.max(0.001, s.response) ** 2, 1 / (2 * STEP ** 2));
      const damping = Math.sqrt(stiffness) * 2 * s.damping;
      s.script += Math.max(0, dt);
      if (s.script - s.sim > MAX_LAG) s.sim = s.script - MIN_FRAME;
      while (s.sim < s.script) {
        const mid = s.velocity + s.force * (STEP / 2);
        s.value += mid * STEP;
        s.force = mid * -damping + (s.target - s.value) * stiffness;
        s.velocity = mid + s.force * (STEP / 2);
        s.sim += STEP;
      }
      if (atRest(s)) s.value = s.target;
    };
    const turnTo = (s: Spring, deg: number) => (s.target = s.value + shortest(s.value, deg));

    // --- paths: candidates from the start's and end's click direction, with and without an arc, best one wins ---
    const bounded = (b: { width: number; height: number }, p: Pt, d: Pt, l: number) => {
      if (d.x < 0) l = Math.min(l, p.x / -d.x);
      if (d.x > 0) l = Math.min(l, (b.width - p.x) / d.x);
      if (d.y < 0) l = Math.min(l, p.y / -d.y);
      if (d.y > 0) l = Math.min(l, (b.height - p.y) / d.y);
      return { x: p.x + d.x * Math.max(0, l), y: p.y + d.y * Math.max(0, l) };
    };
    const candidates = (b: { width: number; height: number }, start: Pt, end: Pt): Path[] => {
      const click = fromDegrees(PATH.clickAngle), back = { x: -click.x, y: -click.y };
      const d = dist(start, end), dir = unit({ x: end.x - start.x, y: end.y - start.y });
      const sh = Math.max(48, Math.min(640, d * PATH.startHandle, d * 0.9));
      const eh = Math.max(48, Math.min(640, d * PATH.endpointHandle, d * 0.9));
      const sc = bounded(b, start, click, sh), ec = bounded(b, end, back, eh);
      const natural = { x: -dir.y, y: dir.x };
      const sign = natural.x * click.x + natural.y * click.y >= 0 ? 1 : -1;
      const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
      const arcD = Math.max(50, Math.min(520, d * PATH.arcSize)), arcH = Math.max(38, Math.min(440, d * PATH.arcFlow));
      const out: Path[] = [
        { start, end, arc: false, segments: [{ c1: sc, c2: ec, end }] },
        { start, end, arc: false, segments: [{ c1: bounded(b, start, click, sh * 0.65), c2: bounded(b, end, back, eh * 0.65), end }] },
      ];
      for (const ds of [0.55, 0.8, 1.05]) {
        for (const hs of [0.65, 1, 1.35]) {
          for (const side of [sign, -sign]) {
            const arc = { x: mid.x + natural.x * side * arcD * ds + click.x * sh * 0.16, y: mid.y + natural.y * side * arcD * ds + click.y * sh * 0.16 };
            const h = arcH * hs;
            out.push({ start, end, arc: true, segments: [
              { c1: sc, c2: { x: arc.x - dir.x * h, y: arc.y - dir.y * h }, end: arc },
              { c1: { x: arc.x + dir.x * h, y: arc.y + dir.y * h }, c2: ec, end },
            ] });
          }
        }
      }
      return out.slice(0, PATH.candidates);
    };
    const metrics = (path: Path, b?: { width: number; height: number }) => {
      const inside = (p: Pt) => !b || (p.x >= PATH.boundsMargin && p.x <= b.width - PATH.boundsMargin && p.y >= PATH.boundsMargin && p.y <= b.height - PATH.boundsMargin);
      let length = 0, energy = 0, maxTurn = 0, turn = 0, inBounds = inside(path.start), prevAngle: number | null = null;
      let from = path.start, prev = path.start;
      for (const seg of path.segments) {
        for (let i = 1; i <= 24; i++) {
          const p = cubic(from, seg, i / 24);
          length += dist(prev, p);
          inBounds &&= inside(p);
          if (dist(prev, p) > 0.01) {
            const angle = Math.atan2(p.y - prev.y, p.x - prev.x);
            if (prevAngle != null) {
              const da = shortest(prevAngle, angle, Math.PI * 2);
              energy += da * da;
              maxTurn = Math.max(maxTurn, Math.abs(da));
              turn += Math.abs(da);
            }
            prevAngle = angle;
          }
          prev = p;
        }
        from = seg.end;
      }
      return { length, energy, maxTurn, turn, inBounds };
    };
    const against = (path: Path) => {
      // how much the move runs against the way the arrow points (down and to the right reads as backing up)
      const c = fromDegrees(BASE_ROTATION - 360), d = unit({ x: path.end.x - path.start.x, y: path.end.y - path.start.y });
      return clamp((-(d.x * c.x + d.y * c.y) - 0.08) / 0.92, 0, 1);
    };
    const choose = (b: { width: number; height: number }, start: Pt, end: Pt) => {
      let best: Path | null = null, bestScore = Infinity, inBest: Path | null = null, inScore = Infinity;
      for (const c of candidates(b, start, end)) {
        const m = metrics(c, b);
        const extra = Math.max(0, m.length / Math.max(1, dist(start, end)) - 1);
        const score = m.length + extra * 320 + m.energy * 140 + m.maxTurn * 180 + m.turn * 18 + against(c) * 90 + (c.arc ? 45 : 0);
        if (score < bestScore) [best, bestScore] = [c, score];
        if (m.inBounds && score < inScore) [inBest, inScore] = [c, score];
      }
      return (inBest ?? best)!;
    };
    const pathResponse = (path: Path) => {
      const m = metrics(path);
      const extra = Math.max(0, m.length / Math.max(1, dist(path.start, path.end)) - 1);
      const complexity = clamp(clamp(extra / 0.55, 0, 1) * 0.42 + clamp(m.turn / (Math.PI * 1.4), 0, 1) * 0.38 + clamp(m.energy / 1.25, 0, 1) * 0.2, 0, 1);
      const base = 0.42 + clamp((m.length - 180) / 760, 0, 1) * 0.22 + complexity * 0.12 + against(path) * 0.28 + (path.arc ? 0.04 : 0);
      return clamp(base * 0.7 * (path.arc ? 0.9 : 1), 0.12, 2.2);
    };
    const sample = (path: Path, progress: number) => {
      const p = clamp(progress, 0, 1), n = path.segments.length;
      const f = p === 1 ? n - 1 : p * n, i = Math.floor(f), t = p === 1 ? 1 : f - i;
      const start = i === 0 ? path.start : path.segments[i - 1].end;
      return { point: cubic(start, path.segments[i], t), tangent: tangent(start, path.segments[i], t) };
    };

    // --- the model ---
    type Model = {
      point: Pt; motion: Motion | null; x: Spring; y: Spring; rotation: number; rotationS: Spring; axis: number; axisS: Spring;
      tilt: Spring; squash: Spring; stretch: Spring; visibility: Spring; think: number | null;
    };
    let m: Model | null = null;
    const model = (p: Pt): Model => ({
      point: p, motion: null, x: spring(p.x, POSITION), y: spring(p.y, POSITION), rotation: BASE_ROTATION,
      rotationS: spring(BASE_ROTATION, ROTATION), axis: 0, axisS: spring(0, ROTATION), tilt: spring(0, SCOOT_ROTATION),
      squash: spring(1, SCOOT_STRETCH), stretch: spring(1, STRETCH), visibility: spring(0, VISIBILITY), think: null,
    });
    const setPositionSpring = (m: Model, response: number, damping: number) => {
      for (const s of [m.x, m.y]) Object.assign(s, { response, damping });
    };
    const setPoint = (m: Model, p: Pt) => {
      m.point = p;
      reset(m.x, p.x);
      reset(m.y, p.y);
    };
    const resetScoot = (m: Model) => {
      reset(m.axisS, 0);
      reset(m.tilt, 0);
      reset(m.squash, 1);
      m.axis = 0;
    };
    const snap = (m: Model, p: Pt) => {
      m.motion = null;
      setPoint(m, p);
      reset(m.rotationS, BASE_ROTATION);
      m.rotation = BASE_ROTATION;
      resetScoot(m);
      reset(m.stretch, 1);
    };
    const begin = (m: Model, to: Pt) => {
      m.think = null;
      const start = { ...m.point };
      if (dist(start, to) <= SHORT_DISTANCE) {
        const d = unit({ x: to.x - start.x, y: to.y - start.y });
        setPositionSpring(m, POSITION.response, POSITION.damping);
        m.x.target = to.x;
        m.y.target = to.y;
        turnTo(m.rotationS, BASE_ROTATION);
        const axis = Math.hypot(d.x, d.y) < 0.001 ? 0 : (Math.atan2(d.y, d.x) * 180) / Math.PI;
        turnTo(m.axisS, axis);
        m.motion = { mode: "scoot", start, end: to, axis, tilt: clamp(d.x * 0.75 - d.y * 0.62, -1, 1) * SCOOT_ROTATION_LIMIT, progress: spring(0, SCOOT_PROGRESS, 1) };
        return;
      }
      const path = choose({ width: innerWidth, height: innerHeight }, start, to);
      const response = pathResponse(path);
      setPositionSpring(m, clamp(response * 0.18, 0.035, 0.12), 0.9);
      m.motion = { mode: "bezier", path, progress: spring(0, { damping: 0.9, response }, 1) };
    };
    const stepPosition = (m: Model, dt: number) => {
      const prev = m.point;
      for (const s of [m.x, m.y, m.rotationS, m.axisS]) step(s, dt);
      m.point = { x: m.x.value, y: m.y.value };
      m.rotation = m.rotationS.value;
      m.axis = m.axisS.value;
      return dist(prev, m.point) / Math.max(dt, STEP);
    };
    const there = (m: Model, p: Pt) =>
      dist(m.point, p) <= ARRIVAL_DISTANCE && Math.abs(m.x.velocity) <= ARRIVAL_VELOCITY && Math.abs(m.y.velocity) <= ARRIVAL_VELOCITY;
    /** Advances the model by dt seconds; true when the move has just come to rest. */
    const advance = (m: Model, dt: number, now: number) => {
      let arrived = false;
      const mo = m.motion;
      if (!mo) {
        m.stretch.target = 1;
        m.squash.target = 1;
        m.tilt.target = 0;
      } else if (mo.mode === "bezier") {
        m.squash.target = 1;
        m.tilt.target = 0;
        step(mo.progress, dt);
        const progress = clamp(mo.progress.value, 0, 1), at = sample(mo.path, progress);
        m.x.target = at.point.x;
        m.y.target = at.point.y;
        turnTo(m.rotationS, angleOf(at.tangent));
        turnTo(m.axisS, 0);
        m.stretch.target = clamp(1 - stepPosition(m, dt) / 5500, 0.65, 1); // faster, narrower
        if (progress >= 0.999 && Math.abs(mo.progress.velocity) < 0.01 && there(m, at.point)) {
          const end = sample(mo.path, 1);
          setPoint(m, end.point);
          reset(m.rotationS, (m.rotation = angleOf(end.tangent)));
          reset(m.axisS, (m.axis = 0));
          reset(m.stretch, 1);
          arrived = true;
        }
      } else {
        step(mo.progress, dt);
        m.x.target = mo.end.x;
        m.y.target = mo.end.y;
        turnTo(m.axisS, mo.axis);
        turnTo(m.rotationS, BASE_ROTATION);
        stepPosition(m, dt);
        const v = { x: mo.end.x - mo.start.x, y: mo.end.y - mo.start.y }, l2 = v.x * v.x + v.y * v.y;
        const progress = l2 < 0.001 ? 1 : clamp(((m.point.x - mo.start.x) * v.x + (m.point.y - mo.start.y) * v.y) / l2, 0, 1);
        const swell = Math.sin(Math.min(1, progress) * Math.PI);
        m.stretch.target = 1;
        m.squash.target = lerp(1, lerp(1, 0, swell), SCOOT_STRETCH_MIX);
        m.tilt.target = mo.tilt * swell;
        if (progress >= 0.999 && Math.abs(mo.progress.velocity) < 0.01 && there(m, mo.end)) {
          setPoint(m, mo.end);
          reset(m.rotationS, (m.rotation = BASE_ROTATION));
          resetScoot(m);
          reset(m.stretch, 1);
          arrived = true;
        }
      }
      if (arrived) {
        m.motion = null;
        m.think = now; // a short wiggle once it's there
      }
      for (const s of [m.visibility, m.stretch, m.squash, m.tilt]) step(s, dt);
      return arrived;
    };
    const animating = (m: Model) =>
      m.motion != null || m.think != null || ![m.x, m.y, m.rotationS, m.axisS, m.tilt, m.squash, m.stretch, m.visibility].every(settled);
    const thinkRotation = (m: Model, now: number) => {
      if (m.think == null) return m.rotation;
      const t = (now - m.think) / 1000, envelope = Math.min(1, t / THINK_DURATION);
      if (envelope >= 1) {
        m.think = null;
        return m.rotation;
      }
      return m.rotation + Math.sin((t / THINK_PERIOD) * Math.PI * 2) * Math.sin(envelope * Math.PI) * THINK_DEGREES;
    };
    const draw = (m: Model, now: number) => {
      const vis = clamp(m.visibility.value, 0, 1), scale = lerp(VISIBILITY_SCALE_MIN, 1, vis), blur = lerp(VISIBILITY_BLUR_MAX, 0, vis);
      const squash = clamp(m.squash.value, 0, 1);
      cur.style.transform = `translate(${round(m.point.x)}px, ${round(m.point.y)}px)`;
      cur.style.opacity = String(round(vis));
      const across = Math.abs(shortest(0, m.axis)) > 0.001 || Math.abs(squash - 1) > 0.001
        ? `rotate(${round(m.axis)}deg) scale(1, ${round(squash)}) rotate(${round(-m.axis)}deg) ` : "";
      tip.style.transform = `${across}rotate(${round(thinkRotation(m, now) + m.tilt.value)}deg) ` +
        `scale(${round(m.stretch.value * scale)}, ${round(scale)}) rotate(${IMAGE_ROTATION}deg)`;
      tip.style.filter = blur > 0.01 ? `blur(${round(blur)}px)` : "none";
    };

    // --- the frame loop: requestAnimationFrame, with a timer in case the tab isn't drawing (a background tab's
    // timers still run, about once a second, and the springs catch up); it stops once everything has settled ---
    let frame: { raf: number; timer: number } | null = null, running = false, last = 0, first = false;
    let pending: (() => void) | null = null, goal: Pt | null = null, idle = 0;
    const arrive = () => {
      const f = pending;
      pending = goal = null;
      try {
        f?.();
      } catch {}
    };
    const rest = () => {
      // idle for a while: fade out (the next action brings it back)
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (m) m.visibility.target = 0;
        request();
      }, 15000);
    };
    const tick = (now: number) => {
      frame = null;
      if (!m) return;
      const dt = first ? MIN_FRAME : Math.max(MIN_FRAME, (now - last) / 1000);
      first = false;
      last = now;
      const arrived = advance(m, dt, now);
      draw(m, now);
      if (goal && dist(m.point, goal) <= ARRIVE_EARLY) arrive();
      if (arrived) {
        arrive();
        rest();
      }
      if (animating(m)) request();
      else running = false;
    };
    const request = () => {
      if (frame || !m) return;
      if (!running) [running, first] = [true, true];
      let done = false;
      const run = (now: number) => {
        if (done) return;
        done = true;
        cancelAnimationFrame(f.raf);
        clearTimeout(f.timer);
        tick(now);
      };
      const f = { raf: requestAnimationFrame(run), timer: setTimeout(() => run(performance.now()), 34) };
      frame = f;
    };
    /** Sends the cursor to `to` (from `start` if it has never been anywhere) and runs `then` when it gets there. */
    const go = (to: Pt, then: () => void, start: Pt = to) => {
      clearTimeout(idle);
      arrive(); // what it was on its way to show, it shows now
      m ??= model(start);
      m.visibility.target = 1;
      pending = then;
      goal = to;
      if (dist(m.point, to) < 0.5) {
        snap(m, to);
        draw(m, performance.now());
        arrive();
        rest();
      } else {
        begin(m, to);
        first = true;
        draw(m, performance.now());
      }
      request();
    };
    return { host, stage, fx, cur, grab, press, name, dot, text, reshow, go, seq: 0 };
  }

  // --- the action ---
  s.reshow();
  if (s.text.textContent !== label) s.text.textContent = label;
  const seq = ++s.seq;
  const end = a.kind === "drag" ? { x: a.to_x, y: a.to_y } : { x: a.x, y: a.y };
  // new here: in from where the last page left it, or from up and to the left
  const start = from ?? { x: a.x - 70, y: a.y - 56 };
  // the tag stays on screen: to the left near the right edge, above near the bottom
  const w = s.name.offsetWidth || 120;
  css(s.name, { left: end.x + 15 + w > innerWidth - 4 ? `${-w - 8}px` : "15px", top: end.y + 44 > innerHeight ? "-30px" : "21px" });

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
  const pulse = () =>
    s.dot.animate([{ transform: "scale(1)", opacity: 1 }, { transform: "scale(1.7)", opacity: 0.55 }, { transform: "scale(1)", opacity: 1 }],
      { duration: 420, easing: "ease-in-out" });

  // each effect runs when the cursor gets to the point (or at once, if the next action comes first)
  if (a.kind === "click") {
    s.go(end, () => {
      pulse();
      const n = Math.max(1, Math.min(3, a.count ?? 1));
      for (let i = 0; i < n; i++) {
        press(i * 120);
        ring(a.x, a.y, i * 120, a.button === "right", i ? 30 : 38);
      }
      if (a.button === "middle") ring(a.x, a.y, 60, false, 22);
    }, start);
  } else if (a.kind === "hover") {
    s.go(end, () => {
      pulse();
      const h = div(s.fx, { left: `${a.x}px`, top: `${a.y}px`, width: "44px", height: "44px", margin: "-22px 0 0 -22px", "border-radius": "50%",
        background: INK, opacity: "0" });
      once(h, [{ opacity: 0, transform: "scale(.3)" }, { opacity: 0.22, transform: "scale(.7)", offset: 0.3 }, { opacity: 0, transform: "scale(1.15)" }],
        { duration: 650, easing: "ease-out" });
    }, start);
  } else if (a.kind === "type") {
    s.go(end, () => {
      pulse();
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
      pulse();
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
      pulse();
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
