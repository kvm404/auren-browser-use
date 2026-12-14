/**
 * The page as text (docs/protocol.md, page.snapshot): Accessibility.getFullAXTree per same-process frame,
 * joined to DOM facts by backendDOMNodeId, plus clickable elements the AX tree misses. One node per line,
 * names and values JSON-quoted so page text can't break a line or forge one.
 */
import { fail } from "./errors";
import { frameAllowed, frames, mainFrame, send, unchanged, type Frame } from "./element";
import { allows } from "./policy";
import * as refs from "./refs";

export interface Options {
  interactive: boolean;
  max_chars: number;
  /** Only this element and what's inside it. */
  scope?: { frameId: string; backendNodeId: number };
  /** Only lines holding this text (any case), with the row or list item around each, and the lines above them. */
  find?: string;
}
export interface Snapshot {
  text: string; refs: Record<string, { role: string; name: string }>; truncated: boolean; doc: string;
  /** `find`: how many lines hold the text; `more` when only the first FIND_SHOWN of them are shown. */
  found?: number; more?: boolean;
}

const MAX_NODES = 100_000;
const FIND_CHARS = 5_000_000; // how much of the page `find` looks through
const FIND_SHOWN = 200; // matches `find` shows (all are counted)
// Date, time and colour inputs are one field each (their parts inside are Chrome's own).
const INTERACTIVE = new Set(["button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option",
  "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem", "DisclosureTriangle",
  "Date", "DateTime", "InputTime", "ColorWell"]);
// Named containers get a ref too, where shown (full snapshots): to drop things on, or to read just one part.
const CONTAINER = new Set(["region", "group", "dialog", "alertdialog", "table", "grid", "treegrid", "list", "tree", "form",
  "article", "tabpanel", "navigation", "main", "complementary", "search", "figure"]);
// What a found line shows around it: the record it is part of.
const RECORD = new Set(["row", "listitem", "article", "treeitem", "option"]);
// A tab stop around these (or around anything clickable) is there for the keyboard: it isn't one control. Not a
// plain list or an article: a key-handling panel of text has those inside it.
const RECORDS = new Set(["row", "treeitem", "option", "grid", "treegrid", "tree"]);
// Structure without meaning of its own: its children are shown in its place.
const FLAT = new Set(["generic", "none", "presentation", "paragraph", "RootWebArea", "LayoutTable", "LayoutTableRow",
  "LayoutTableCell", "LabelText", "strong", "emphasis", "code", "time", "mark", "subscript", "superscript", "Abbr", "Ruby"]);
const SKIP = new Set(["InlineTextBox", "ListMarker", "LineBreak"]);
// Controls whose children are their own insides (the editor, a select's options): shown by value instead.
const LEAF = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider", "Date", "DateTime", "InputTime", "ColorWell"]);

/** JSON-quoted, with the line separators some readers split on escaped too. */
const q = (s: string) => JSON.stringify(s).replace(/[\u0085\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
// Long text is cut, with its length kept: text that grows past the cut still shows up in a diff.
const textLine = (t: string) => {
  const f = flat(t);
  return `- text: ${q(cut(f, 300))}` + (f.length > 300 ? ` (${f.length} characters)` : "");
};

function shortUrl(url: string, base: string) {
  try {
    const u = new URL(url);
    return u.origin === new URL(base).origin ? u.pathname + u.search + u.hash : url;
  } catch {
    return url;
  }
}

interface DomFact { password?: boolean; clickable?: boolean; src?: string; scrollable?: boolean; draggable?: boolean; focusable?: boolean }

/**
 * What the AX tree doesn't say: password inputs, iframe sources, elements that look clickable, and elements
 * an agent can act on without them being controls: scroll containers (overflow auto or scroll, with more
 * content than fits), draggable="true" elements, and elements put in the tab order (tabindex >= 0).
 */
async function domFacts(tab: number): Promise<Map<number, DomFact>> {
  const s = await send(tab, "DOMSnapshot.captureSnapshot", { computedStyles: ["cursor", "overflow-x", "overflow-y"], includeDOMRects: true });
  const str: string[] = s.strings;
  const out = new Map<number, DomFact>();
  const scrolls = (o: string | undefined) => o === "auto" || o === "scroll" || o === "overlay";
  for (const d of s.documents) {
    const n = d.nodes;
    const cursor = new Map<number, string>();
    const scroller = new Set<number>();
    d.layout.nodeIndex.forEach((ni: number, li: number) => {
      const st: number[] = d.layout.styles[li];
      cursor.set(ni, str[st[0]]);
      const sr: number[] | undefined = d.layout.scrollRects?.[li], cr: number[] | undefined = d.layout.clientRects?.[li];
      if (!sr || !cr || cr[2] < 1 || cr[3] < 1) return;
      if ((scrolls(str[st[2]]) && sr[3] > cr[3] + 1) || (scrolls(str[st[1]]) && sr[2] > cr[2] + 1)) scroller.add(ni);
    });
    for (let i = 0; i < n.backendNodeId.length; i++) {
      const tag = str[n.nodeName[i]];
      const attrs: number[] = n.attributes?.[i] ?? [];
      const attr = (a: string) => {
        for (let k = 0; k < attrs.length; k += 2) if (str[attrs[k]].toLowerCase() === a) return str[attrs[k + 1]];
        return undefined;
      };
      const f: DomFact = {};
      if (tag === "INPUT" && attr("type")?.toLowerCase() === "password") f.password = true;
      if (tag === "IFRAME" || tag === "FRAME") f.src = attr("src") ?? "";
      const c = cursor.get(i);
      if (c !== undefined && ((c === "pointer" && cursor.get(n.parentIndex[i]) !== "pointer") || attr("onclick") !== undefined)) f.clickable = true;
      // the page's own scroller (html, body) is scrolled without a ref
      if (scroller.has(i) && tag !== "HTML" && tag !== "BODY") f.scrollable = true;
      if (c !== undefined && attr("draggable")?.toLowerCase() === "true") f.draggable = true;
      const ti = attr("tabindex");
      if (c !== undefined && ti !== undefined && /^\s*\d+\s*$/.test(ti)) f.focusable = true;
      if (f.password || f.clickable || f.src !== undefined || f.scrollable || f.draggable || f.focusable) out.set(n.backendNodeId[i], f);
    }
  }
  return out;
}

// A node line is built when the text is: `s` is what follows its name, and `mint` the ref it gets if shown.
interface Mint { frame: Frame; back: number; role: string }
interface Line { depth: number; s: string; shown?: string; label?: string; mint?: Mint; textKey?: string; raw?: string }

/** A snapshot, or null when a frame it read from got another document meanwhile (twice: read once more). */
export async function read(tab: number, opts: Options): Promise<Snapshot | null> {
  return (await extract(tab, opts)) ?? extract(tab, opts);
}

async function extract(tab: number, opts: Options): Promise<Snapshot | null> {
  const fs = await frames(tab);
  const main = mainFrame(fs);
  // an about:blank page whose origin (its opener's) is blocked; other pages were judged by their URL (withPage)
  if (main.url.startsWith("about:") && !frameAllowed(main, fs)) fail("blocked_site", "this site is blocked by the site lists");
  const m = await refs.minter(tab);
  m.documents(new Map([...fs.values()].map((f) => [f.id, f.loaderId])));
  const reachable = (f: Frame): boolean => frameAllowed(f, fs) && (!f.parentId || (fs.has(f.parentId) && reachable(fs.get(f.parentId)!)));
  const owners = new Map<number, Frame>();
  const trees = new Map<string, any[]>();
  for (const f of fs.values()) {
    if (f.parentId) {
      const o = await send(tab, "DOM.getFrameOwner", { frameId: f.id }).catch((e) => {
        if (e.code === "dialog_open") throw e;
        return null;
      });
      if (o) owners.set(o.backendNodeId, f);
    }
    if (reachable(f)) trees.set(f.id, (await send(tab, "Accessibility.getFullAXTree", { frameId: f.id })).nodes);
  }
  const dom = await domFacts(tab);
  const lines: Line[] = [];
  let truncated = false;
  let size = 0;
  const push = (l: Line) => {
    lines.push(l);
    size += l.s.length + (l.label?.length ?? 0) + 2 * l.depth + 20;
  };

  const walkFrame = (f: Frame, depth: number) => {
    const nodes = trees.get(f.id) ?? [];
    const byId = new Map<string, any>(nodes.map((n) => [n.nodeId, n]));
    let count = 0;
    /** Whether any node below one passes `test` (ignored ones, which get no line, don't count). */
    const below = (test: (c: any) => boolean) => {
      const seen = new Map<string, boolean>();
      const has = (n: any): boolean => {
        if (!seen.has(n.nodeId)) {
          seen.set(n.nodeId, false);
          seen.set(n.nodeId, (n.childIds ?? []).some((id: string) => {
            const c = byId.get(id);
            return c && ((!c.ignored && test(c)) || has(c));
          }));
        }
        return seen.get(n.nodeId)!;
      };
      return has;
    };
    const hasInteractive = below((c) => INTERACTIVE.has(c.role?.value));
    const hasParts = below((c) => RECORDS.has(c.role?.value) || dom.get(c.backendDOMNodeId)?.clickable === true);
    const textOf = (n: any): string => {
      let out = "";
      const go = (x: any) => {
        if (!x || out.length > 150) return;
        if (x.role?.value === "StaticText") out += " " + (x.name?.value ?? "");
        else for (const id of x.childIds ?? []) go(byId.get(id));
      };
      go(n);
      return flat(out);
    };

    const visit = (id: string, depth: number, ctx: string, inside: boolean, parentKey: string) => {
      if (size > (opts.find ? FIND_CHARS : opts.max_chars)) return void (truncated = true);
      if (++count > MAX_NODES) return void (truncated = true);
      const n = byId.get(id);
      if (!n) return;
      const role: string = n.role?.value ?? "";
      if (SKIP.has(role)) return;
      const kids = (d: number, c: string, ins: boolean) => {
        for (const k of n.childIds ?? []) visit(k, d, c, ins, `${f.id}:${n.nodeId}`);
      };
      if (n.ignored) return kids(depth, ctx, inside);
      const name = String(n.name?.value ?? "");
      const back: number | undefined = n.backendDOMNodeId;
      if (role === "Iframe" || role === "IframePresentational") return iframe(back, depth, f);
      if (role === "StaticText") {
        const t = name.replace(/\s+/g, " ");
        if (opts.interactive || !t.trim() || (ctx && ctx.includes(t.trim()))) return;
        const last = lines[lines.length - 1];
        if (last?.textKey === parentKey && last.depth === depth) {
          last.raw += t;
          last.s = textLine(last.raw!);
        } else push({ depth, s: textLine(t), textKey: parentKey, raw: t });
        return;
      }
      const props: Record<string, any> = Object.fromEntries((n.properties ?? []).map((p: any) => [p.name, p.value?.value]));
      let shown = role;
      let interactive = INTERACTIVE.has(role);
      const fact = back ? dom.get(back) : undefined;
      if (!interactive && props.editable && props.focusable) [shown, interactive] = ["textbox", true];
      if (!interactive && !inside && fact?.clickable && !hasInteractive(n)) [shown, interactive] = ["clickable", true];
      const leaf = LEAF.has(role) || shown === "textbox";
      // Not a control, but something to scroll, drag or focus: it gets a ref. One with no role of its own is
      // shown by what it is (`scrollable`, `draggable`, `focusable`); the others are flags after the ref.
      const bare = FLAT.has(role) || ((role === "Section" || role === "group") && !name) || !role; // no role of its own
      // A bare tab stop would be taken for one control, so not one around rows or clickable things.
      const focusable = !interactive && !inside && fact?.focusable === true && !hasInteractive(n) && !(bare && hasParts(n));
      const kinds = [fact?.scrollable && !leaf && "scrollable", fact?.draggable && "draggable", focusable && "focusable"].filter(Boolean) as string[];
      if (kinds.length && !interactive && bare) shown = kinds.shift()!;
      const marked = !interactive && (shown !== role || kinds.length > 0);
      if (!interactive && !marked && (FLAT.has(role) || (!name && (role === "group" || role === "Section")) || (opts.interactive && role !== "heading"))) {
        return kids(depth, ctx, inside);
      }
      const label = name || (refs.TEXT_NAMED.has(shown) ? textOf(n) : "");
      let s = "";
      for (const k of kinds) s += ` [${k}]`;
      if (props.level) s += ` [level=${props.level}]`;
      if (props.checked === "true") s += " [checked]";
      else if (props.checked === "mixed") s += " [checked=mixed]";
      if (props.pressed === "true") s += " [pressed]";
      if (props.selected === true) s += " [selected]";
      if (props.expanded === true) s += " [expanded]";
      if (props.disabled === true) s += " [disabled]";
      if (role === "link" && props.url) s += ` → ${q(cut(shortUrl(String(props.url), f.url), 200))}`;
      if (leaf) {
        const v = n.value?.value;
        if (back && dom.get(back)?.password) {
          if (v) s += ": [password]";
        } else if (v !== undefined && v !== "") s += ": " + q(cut(String(v), 300));
      }
      if (role === "combobox") s += optionsHint(n, byId);
      const named = CONTAINER.has(role) && name !== "";
      push({ depth, s, shown, label, mint: (interactive || named || marked) && back ? { frame: f, back, role } : undefined });
      if (!leaf) kids(depth + 1, label, inside || interactive || shown === "focusable");
    };

    const start = opts.scope && f.id === opts.scope.frameId ? opts.scope.backendNodeId : undefined;
    const root = start !== undefined ? nodes.find((n) => n.backendDOMNodeId === start) : (nodes.find((n) => !n.parentId) ?? nodes[0]);
    if (start !== undefined && !root) fail("stale_ref", "the element is no longer on the page: take a new snapshot");
    if (root) visit(root.nodeId, depth, "", false, "");
  };

  const iframe = (back: number | undefined, depth: number, parent: Frame) => {
    const f = back !== undefined ? owners.get(back) : undefined;
    if (f) {
      const origin = f.origin && f.origin !== "null" && f.origin !== "://" ? f.origin : f.url;
      if (!reachable(f)) return push({ depth, s: `- iframe ${q(origin)} [blocked]` });
      push({ depth, s: `- iframe ${q(origin)}` });
      return walkFrame(f, depth + 1);
    }
    let url = "";
    try {
      url = new URL((back !== undefined && dom.get(back)?.src) || "about:blank", parent.url).href;
    } catch {}
    const origin = url.startsWith("http") ? new URL(url).origin : url;
    push({ depth, s: `- iframe ${q(origin)} ${url.startsWith("http") && !allows(url) ? "[blocked]" : "[cross-site, not read]"}` });
  };

  const top = opts.scope ? fs.get(opts.scope.frameId) : main;
  if (top && trees.has(top.id)) walkFrame(top, 0);

  // A nameless clickable (or draggable, focusable) is named by its text, read the way an action re-reads it
  // (element.shownName). Asked all at once: one by one each answer takes some 16 ms, seconds on an app page.
  await Promise.all(lines.filter((x) => refs.TEXT_NAMED.has(x.shown ?? "") && x.mint).slice(0, 300).map(async (l) => {
    const r = await send(tab, "Accessibility.queryAXTree", { backendNodeId: l.mint!.back, role: "StaticText" }).catch((e) => {
      if (e.code === "dialog_open") throw e;
      return null;
    });
    if (r) l.label = refs.joinText(r.nodes.map((x: any) => String(x.name?.value ?? "")));
  }));
  // What was read was judged by the documents the frames showed at the start: a new one may be blocked.
  if (!(await unchanged(tab, [...trees.keys()].map((id) => fs.get(id)!)))) return null;
  // Refs are minted only for what is shown.
  let text = "";
  const shownRefs: Snapshot["refs"] = {};
  const keep = opts.find ? found(lines, opts.find) : null;
  for (let i = 0; i < lines.length; i++) {
    if (keep && !keep.lines[i]) continue;
    const l = lines[i];
    let s = l.s;
    let ref: string | undefined;
    if (l.shown !== undefined) {
      const name = l.label ?? "";
      // a snapshot never hands out more refs than a tab keeps (its first ones would be stale already)
      if (l.mint && Object.keys(shownRefs).length >= refs.MAX_REFS) {
        truncated = true;
        break;
      }
      ref = l.mint ? m.ref(l.mint.frame.id, l.mint.frame.loaderId, l.mint.back, l.mint.role, name, l.shown) : undefined;
      s = `- ${l.shown}${name ? " " + q(cut(flat(name), 150)) : ""}${ref ? ` [ref=${ref}]` : ""}${s}`;
    }
    s = "  ".repeat(l.depth) + s;
    if (text.length + s.length + 1 > opts.max_chars) {
      truncated = true;
      break;
    }
    text += (text ? "\n" : "") + s;
    if (ref) shownRefs[ref] = { role: l.shown!, name: l.label ?? "" };
  }
  await m.save();
  const out: Snapshot = { text, refs: shownRefs, truncated, doc: main.loaderId };
  if (keep) out.found = keep.count;
  if (keep && keep.count > FIND_SHOWN) out.more = true;
  return out;
}

const OPTIONS_SHOWN = 5;

/** A select's first few options (a combobox doesn't show its insides), e.g. ` [options: "S", "M", … 9 in all]`; "" when none are in the tree. */
function optionsHint(n: any, byId: Map<string, any>): string {
  const names: string[] = [];
  let count = 0;
  const go = (x: any, depth: number) => {
    if (!x || depth > 3 || count > 1000) return;
    const r = x.role?.value;
    if (r === "option" || r === "MenuListOption") {
      if (count++ < OPTIONS_SHOWN) names.push(q(cut(flat(String(x.name?.value ?? "")), 40)));
      return;
    }
    for (const id of x.childIds ?? []) go(byId.get(id), depth + 1);
  };
  for (const id of n.childIds ?? []) go(byId.get(id), 1);
  if (!count) return "";
  return ` [options: ${names.join(", ")}${count > OPTIONS_SHOWN ? `, … ${count} in all` : ""}]`;
}

/** Which lines `find` shows: each match (the first FIND_SHOWN), the row or list item around it, and the lines above; and how many match. */
function found(lines: Line[], find: string) {
  const f = find.toLowerCase();
  const keep = new Array<boolean>(lines.length).fill(false);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!(l.textKey !== undefined ? flat(l.raw!) : `${l.label ?? ""} ${l.s}`).toLowerCase().includes(f)) continue;
    if (++count > FIND_SHOWN) continue;
    let record = i;
    for (let j = i - 1, d = l.depth; j >= 0 && d > 0; j--) {
      if (lines[j].depth >= d) continue;
      d = lines[j].depth;
      keep[j] = true;
      if (record === i && RECORD.has(lines[j].shown ?? "")) record = j;
    }
    keep[record] = true;
    for (let j = record + 1; j < lines.length && lines[j].depth > lines[record].depth; j++) keep[j] = true;
  }
  return { lines: keep, count };
}
