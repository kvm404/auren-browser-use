/**
 * chrome.debugger lifecycle: attach on demand, focus emulation (background tabs act focused), dialog and
 * file-chooser interception, detach at turn.end or when idle, and the user's Cancel always wins.
 * Attachments and cancellations are journaled in chrome.storage.session, so a restarted worker can let go of
 * what the previous one attached and still honours the user's Cancel.
 */
import { AbuError, fail } from "./errors";
import { emit } from "./link";
import { getPolicy } from "./policy";
import { inTab } from "./queue";
import { sessionOf } from "./tabs";

const attached = new Set<number>();
const cancelled = new Set<number>();
// Attachments Chrome dropped while abu was using them (not the user's Cancel): page work re-attaches.
const lost = new Set<number>();
const reattaching = new Map<number, Promise<void>>();
// Bumped whenever abu itself lets go of a tab (turn.end, idle, timeout): a recovery under way stops then.
const epochs = new Map<number, number>();
const epoch = (tab: number) => epochs.get(tab) ?? 0;
const turns = new Map<string, Set<number>>();
const idle = new Map<number, ReturnType<typeof setTimeout>>();
/** A JavaScript dialog open in a tab, as results and errors show it. */
export interface Dialog { id: string; type: string; message: string; default: string }
// The dialog open in each tab. Only the attachment that saw a dialog open can answer it: Chrome tells a new one
// "No dialog is showing", and its Page.enable waits for the dialog to close. So abu keeps the attachment while
// a dialog is open, and a record outlives a lost attachment (`lost`) until the dialog is known to be gone.
const dialogs = new Map<number, Dialog & { lost: boolean }>();
// Page work an open dialog held back (a watch to take down after the action that opened the dialog): it runs
// when the dialog closes. A watch left up would stop the next click as stray.
const held = new Map<number, (() => Promise<void> | void)[]>();
const choosers = new Map<string, { tab: number; backendNodeId: number; frameId: string; multiple: boolean }>();
const generations = new Map<number, number>();
// Ids stay unique across worker restarts: a late answer to an old worker's dialog can't hit a new one.
const prefix = crypto.randomUUID().slice(0, 8);
let counter = 0;
const nextId = (kind: string) => `${kind}${prefix}.${++counter}`;

type Listener = (tab: number, method: string, params: any) => void;
const listeners = new Set<Listener>();
/** Lets other modules (the page model) follow CDP events. Returns a function that stops it. */
export function onCdpEvent(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Counts attachments of a tab: what an earlier attachment created (isolated worlds) is gone in a new one. */
export const generation = (tab: number) => generations.get(tab) ?? 0;

const journal = () => chrome.storage.session.set({ debugJournal: [...attached], debugCancelled: [...cancelled] });

// Chrome drops an extension's debugger from a page when a frame of another extension loads in it
// (QuillBot, Grammarly and the like put their panels in such frames).
const FOREIGN = /of different extension/i;
const GONE = /not attached|detached while handling|of different extension/i;
// Commands that act on the page: never sent again after the attachment changed under them (the page may be
// another document by then, unchecked), only re-attached for what follows.
const ACTS = /^(Input\.|Page\.(navigate|reload|navigateToHistoryEntry|handleJavaScriptDialog)$|DOM\.setFileInputFiles$|Runtime\.(evaluate|callFunctionOn)$)/;
const FOREIGN_MSG =
  "another extension has a frame in this page, and Chrome doesn't let abu debug a page while it does (password managers show one while a form field has focus): page.navigate still works (reload, or another url), or turn that extension off for this site";
const foreign = (method: string, detail: string): never => fail("extension_frame", FOREIGN_MSG, undefined, { method, detail, untrusted: true });

/**
 * One DevTools command, bounded: a command Chrome doesn't answer within `ms` resets the attachment (so the
 * tab's queue is released and nothing half-done lingers) and fails with `timeout`. Commands left waiting
 * behind an open dialog are not reset: answering the dialog unblocks them. An attachment Chrome dropped is
 * re-made (for up to about 2.5 s), and the command sent again when it can't have reached the page.
 */
export async function cdp<T = any>(tab: number, method: string, params: object = {}, ms = 30_000, retries = 5): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = Symbol();
  try {
    const r = await Promise.race([
      chrome.debugger.sendCommand({ tabId: tab }, method, params),
      new Promise<typeof late>((resolve) => (timer = setTimeout(() => resolve(late), ms))),
    ]);
    if (r === late) {
      if (!dialogs.has(tab)) await detach(tab);
      return fail("timeout", "Chrome didn't answer a DevTools command in time", undefined, { method });
    }
    return r as T;
  } catch (e) {
    if (e instanceof AbuError) throw e;
    const msg = String(e instanceof Error ? e.message : e);
    if (GONE.test(msg)) {
      if (attached.delete(tab)) {
        console.info("abu: the debugger went away", { tab, method, detail: msg.slice(0, 300), dialog: dialogs.has(tab) });
        lost.add(tab);
        forget(tab);
        void journal();
        // Chrome may have refused just this command and kept the attachment: let go of it for sure.
        if (FOREIGN.test(msg)) await chrome.debugger.detach({ tabId: tab }).catch(() => {});
      }
      refuseIfCancelled(tab);
      if (lost.has(tab) && retries > 0) {
        // Chrome keeps dropping it while the other extension's frame loads: wait a little longer each time.
        const e = epoch(tab);
        await new Promise((r) => setTimeout(r, Math.min(1000, 100 * 2 ** (5 - retries))));
        if (epoch(tab) === e && lost.has(tab)) {
          await reattach(tab);
          if (!ACTS.test(method)) return cdp(tab, method, params, ms, retries - 1);
        }
      }
      if (FOREIGN.test(msg)) foreign(method, msg.slice(0, 300));
    }
    return fail("cdp_error", "Chrome refused a DevTools command", undefined, { method, detail: msg.slice(0, 300), untrusted: true });
  } finally {
    clearTimeout(timer);
  }
}

/** Re-makes an attachment Chrome dropped (one at a time per tab). */
function reattach(tab: number): Promise<void> {
  const e = epoch(tab);
  if (!reattaching.has(tab)) reattaching.set(tab, connect(tab, () => epoch(tab) === e).then(() => touch(tab)).finally(() => reattaching.delete(tab)));
  return reattaching.get(tab)!;
}

/** Puts a tab into the session's turn as soon as a request for it arrives (turn.end waits for it). */
export function enterTurn(session: string, tab: unknown) {
  if (typeof tab !== "number") return;
  if (!turns.has(session)) turns.set(session, new Set());
  turns.get(session)!.add(tab);
}

const SETUP: [string, object][] = [
  ["Page.enable", {}],
  ["Emulation.setFocusEmulationEnabled", { enabled: true }],
  ["Page.setInterceptFileChooserDialog", { enabled: true }],
];

const refuseIfCancelled = (tab: number) => {
  if (cancelled.has(tab)) fail("user_cancelled", "the user cancelled debugging in this tab: it can be used again after turn.end");
};

/**
 * Attaches and sets the tab up, all or nothing. While another extension's frame loads in the page, Chrome
 * refuses or drops the attachment, so that is tried again for about 3 s; a frame that stays makes the page
 * one abu can't work on (`extension_frame`).
 */
async function connect(tab: number, wanted = () => true): Promise<void> {
  for (let i = 0; ; i++) {
    refuseIfCancelled(tab);
    if (!wanted()) fail("cdp_error", "abu let go of the tab while re-attaching", undefined, { method: "attach", detail: "let go" });
    try {
      return await connectOnce(tab);
    } catch (e) {
      const detail = String((e as any)?.data?.detail ?? "");
      const dropped = e instanceof AbuError && (e.code === "extension_frame" || (e.code === "cdp_error" && GONE.test(detail)));
      if (!dropped) throw e;
      if (i >= 5) foreign((e as any).data?.method ?? "attach", detail);
      await new Promise((r) => setTimeout(r, 200 * (i + 1)));
    }
  }
}

async function connectOnce(tab: number, again = false): Promise<void> {
  try {
    await chrome.debugger.attach({ tabId: tab }, "1.3");
  } catch (e) {
    const msg = String(e instanceof Error ? e.message : e);
    if (/already attached/i.test(msg)) {
      // Chrome says so when this extension still holds the tab: an attachment it dropped only in part. Let go
      // of it (this detaches abu only) and attach once more.
      if (!again) {
        await chrome.debugger.detach({ tabId: tab }).catch(() => {});
        return connectOnce(tab, true);
      }
      fail("debugger_busy", "DevTools or another extension is debugging this tab");
    }
    if (/no tab with/i.test(msg)) fail("no_tab", "there is no tab with that id (it was closed)");
    if (FOREIGN.test(msg)) foreign("attach", msg.slice(0, 300));
    fail("unsupported_page", "this page can't be debugged (a browser or extension page)", undefined, { detail: msg.slice(0, 300), untrusted: true });
  }
  attached.add(tab);
  lost.delete(tab);
  generations.set(tab, generation(tab) + 1);
  try {
    await journal();
    for (const [method, params] of SETUP) {
      // A dialog seen open before the attachment was lost: a page that answers at once has no dialog any more,
      // one that doesn't is still blocked by it (not 30 s of waiting, then the same).
      const seen = method === "Page.enable" ? dialogs.get(tab) : undefined;
      await cdp(tab, method, params, seen ? 2_000 : 30_000, 0).catch((e) => (seen && e?.code === "timeout" ? blocked(tab) : Promise.reject(e)));
      if (seen && dialogs.get(tab) === seen && dialogs.delete(tab)) closed(tab);
      refuseIfCancelled(tab);
      if (!attached.has(tab)) fail("cdp_error", "the debugger went away while attaching", undefined, { method, detail: "detached" });
    }
  } catch (e) {
    await drop(tab);
    refuseIfCancelled(tab);
    throw e;
  }
}

/** Attaches if needed and counts this as page work for the session's turn. */
export async function attach(tab: number, session: string): Promise<void> {
  refuseIfCancelled(tab);
  if (!attached.has(tab)) await connect(tab);
  enterTurn(session, tab);
  touch(tab);
}

/** Restarts the tab's idle timer. Only page work calls this (not heartbeats or status). */
function touch(tab: number) {
  clearTimeout(idle.get(tab));
  const seconds = getPolicy()?.idle_detach ?? 30;
  // Not while a dialog is open: a new attachment couldn't answer it.
  idle.set(tab, setTimeout(() => inTab(tab, async () => (dialogs.has(tab) ? touch(tab) : void (await detach(tab)))), seconds * 1000));
}

/** Everything that only means something while attached. An open dialog stays known, as one abu can't answer. */
function forget(tab: number) {
  clearTimeout(idle.get(tab));
  idle.delete(tab);
  const d = dialogs.get(tab);
  if (d) d.lost = true;
  for (const [k, c] of choosers) if (c.tab === tab) choosers.delete(k);
}

/** abu lets go of the tab: any recovery under way stops. */
export async function detach(tab: number): Promise<boolean> {
  epochs.set(tab, epoch(tab) + 1);
  lost.delete(tab);
  return drop(tab);
}

async function drop(tab: number): Promise<boolean> {
  forget(tab);
  if (!attached.delete(tab)) return false;
  await journal();
  await chrome.debugger.detach({ tabId: tab }).catch(() => {});
  return true;
}

/**
 * A barrier: queues a detach behind the work on every tab of the session's turn, all at once (so a request
 * that arrives later, on any of those tabs, runs after it), then waits for them. The user's Cancel on those
 * tabs is cleared too, unless `keepCancel`: an end-of-turn reset must not wipe a Cancel that arrived a moment
 * before it, whose event the client may not have handled yet.
 */
export async function turnEnd(session: string, keepCancel = false) {
  const tabs = [...(turns.get(session) ?? [])];
  turns.delete(session);
  const results = await Promise.all(tabs.map((tab) =>
    inTab(tab, async () => {
      const holder = sessionOf(tab);
      if (holder && holder !== session) return false; // handed to another session: its attachment now
      if (dialogs.has(tab) && attached.has(tab)) {
        // Detaching would leave the dialog unanswerable (the next turn's attachment can't): the idle detach
        // lets go once it's closed.
        touch(tab);
        return false;
      }
      return detach(tab);
    }).catch(() => false)));
  let changed = false;
  if (!keepCancel) for (const tab of [...cancelled]) if (sessionOf(tab) === session || tabs.includes(tab)) changed = cancelled.delete(tab) || changed;
  // A kept Cancel stays in the turn, so the turn.end that does clear it finds it even if the tab was released.
  if (keepCancel) for (const tab of tabs) if (cancelled.has(tab)) enterTurn(session, tab);
  if (changed) await journal();
  return { detached: tabs.filter((_, i) => results[i]) };
}

export const attachedTabs = () => [...attached];
export function openDialog(tab: number): Dialog | undefined {
  const d = dialogs.get(tab);
  return d && { id: d.id, type: d.type, message: d.message, default: d.default };
}

/** Fails with dialog_open, naming the open dialog and whether abu can answer it. */
export function blocked(tab: number): never {
  const d = dialogs.get(tab);
  if (!d?.lost) {
    return fail("dialog_open", "a JavaScript dialog blocks the page: answer it with dialog.answer", undefined, d && { dialog: openDialog(tab), answerable: true, untrusted: true });
  }
  return fail(
    "dialog_open",
    "a JavaScript dialog blocks the page, and abu can't answer it: the debugger attachment that saw it open is gone, and Chrome lets no other answer it. The user has to answer it in the browser (or close the tab)",
    undefined,
    { dialog: openDialog(tab), answerable: false, untrusted: true },
  );
}

/** Runs `fn` once no dialog is open in the tab (now, when none is). */
export function afterDialog(tab: number, fn: () => Promise<void> | void) {
  if (!dialogs.has(tab)) return void fn();
  held.set(tab, [...(held.get(tab) ?? []), fn]);
}

const running = new Map<number, Promise<unknown>>();

/** The tab's dialog is gone: what it held back runs. The answer waits for it (`running`). */
function closed(tab: number) {
  const fns = held.get(tab) ?? [];
  held.delete(tab);
  if (!fns.length) return;
  const all = Promise.allSettled(fns.map(async (fn) => fn())).finally(() => running.get(tab) === all && running.delete(tab));
  running.set(tab, all);
}

export async function answerDialog(tab: number, dialog: string, accept: boolean, text?: string) {
  const d = dialogs.get(tab);
  if (!d || d.id !== dialog) fail("stale_ref", "that dialog isn't open any more");
  if (d!.lost) blocked(tab);
  const params: Record<string, unknown> = { accept: Boolean(accept) };
  // OK on a prompt sends what its field shows: the default, unless the answer gives text
  if (typeof text === "string") params.promptText = text;
  else if (accept && d!.type === "prompt") params.promptText = d!.default;
  // Only this record: the page may open its next dialog before the answer's reply arrives.
  // The answer returns once what the dialog held back has run (here or on Page.javascriptDialogClosed, whichever
  // came first): the next action finds the page as it should.
  const done = async () => {
    if (dialogs.get(tab) === d && dialogs.delete(tab)) closed(tab);
    await running.get(tab);
  };
  try {
    await cdp(tab, "Page.handleJavaScriptDialog", params);
  } catch (e) {
    if (e instanceof AbuError && /no dialog is showing/i.test(String((e.data as any)?.detail))) {
      await done();
      fail("stale_ref", "that dialog isn't open any more");
    }
    throw e;
  }
  await done();
}

export function chooser(id: string, tab: number) {
  const c = choosers.get(id);
  if (!c || c.tab !== tab) fail("stale_ref", "that file chooser isn't open any more");
  return c!;
}
export const dropChooser = (id: string) => choosers.delete(id);

export function watch() {
  chrome.debugger.onDetach.addListener((source, reason) => {
    const tab = source.tabId;
    if (tab === undefined) return;
    const was = attached.delete(tab);
    if (was) console.info("abu: Chrome detached the debugger", { tab, reason, dialog: dialogs.has(tab) });
    forget(tab);
    // Only the user's Cancel is news: a closed tab says tab.closed, and a dropped attachment is re-made.
    if (reason !== "canceled_by_user") {
      if (was) lost.add(tab);
      return void journal();
    }
    lost.delete(tab);
    cancelled.add(tab);
    void journal();
    const holder = sessionOf(tab);
    if (holder) emit("debugger.detached", { tab, reason }, holder);
  });
  chrome.tabs.onRemoved.addListener((tab) => {
    forget(tab);
    dialogs.delete(tab);
    held.delete(tab);
    running.delete(tab);
    lost.delete(tab);
    if (attached.delete(tab) || cancelled.delete(tab)) void journal();
  });
  chrome.debugger.onEvent.addListener((source, method, params: any) => {
    const tab = source.tabId;
    if (tab === undefined) return;
    const holder = sessionOf(tab);
    if (method === "Page.javascriptDialogOpening") {
      const id = nextId("d");
      dialogs.set(tab, { id, type: params.type, message: params.message ?? "", default: params.defaultPrompt ?? "", lost: false });
      if (holder) emit("dialog.opened", { tab, dialog: id, type: params.type, message: params.message, default: params.defaultPrompt ?? "", untrusted: true }, holder);
    } else if (method === "Page.javascriptDialogClosed") {
      if (dialogs.delete(tab)) closed(tab);
    } else if (method === "Page.fileChooserOpened") {
      const id = nextId("c");
      for (const [k, c] of choosers) if (c.tab === tab) choosers.delete(k); // one open chooser per tab
      choosers.set(id, { tab, backendNodeId: params.backendNodeId, frameId: params.frameId, multiple: params.mode === "selectMultiple" });
      if (holder) emit("filechooser.opened", { tab, chooser: id, multiple: params.mode === "selectMultiple" }, holder);
    } else if (method === "Page.frameNavigated") {
      // a new document in the chooser's frame (or the whole page) ends it
      const top = !params.frame?.parentId;
      for (const [k, c] of choosers) if (c.tab === tab && (top || c.frameId === params.frame?.id)) choosers.delete(k);
    }
    for (const l of listeners) l(tab, method, params);
  });
}

/**
 * After a service-worker restart: let go of the attachments the journal says the previous worker made
 * (Chrome keeps them; this worker knows nothing of their turns), and keep honouring the user's cancels.
 */
export async function cleanSlate() {
  const saved = await chrome.storage.session.get(["debugJournal", "debugCancelled"]);
  const live = new Set((await chrome.tabs.query({})).map((t) => t.id));
  for (const tab of (saved.debugCancelled ?? []) as number[]) if (live.has(tab)) cancelled.add(tab);
  for (const tab of (saved.debugJournal ?? []) as number[]) await chrome.debugger.detach({ tabId: tab }).catch(() => {});
  await journal();
}
