/**
 * Uploads without the browser's file access (docs/protocol.md, "Uploads"). The browser reads a file from a path only
 * for an extension that has "Allow access to file URLs" on, which a store install can't have. So the host opens the
 * file and this reads it from the host in pieces. Each piece goes to the page's isolated world, where the file is
 * built and put in the input; then `input` and `change` fire, as they do for a real pick.
 */
import { fail } from "./errors";
import { ask } from "./link";
import * as el from "./element";
import { updatesItself } from "./compat";
import { hostApi } from "./policy";

/** The first abu API that answers `upload.read`. A plan from an older one is not from the host: a client sent it. */
const HOST_API = 2;

/** What the host says about an upload (src/uploads.rs `plan`). `token` is missing when the files are too many or too big. */
export interface Plan {
  token?: string;
  limit: number;
  max_files: number;
  chunk: number;
  files: { name: string; size: number; type: string; modified: number }[];
}

// The three functions below run in the page's isolated world with `this` = the file input. What they stage in
// `abuUpload` stays out of the page's own scripts, which can't see this world.
const BEGIN = `function(files) {
  if (this.tagName !== 'INPUT' || this.type !== 'file') return 'not_input';
  if (this.matches(':disabled')) return 'disabled';
  if (this.webkitdirectory) return 'directory';
  if (files.length > 1 && !this.multiple) return 'single';
  globalThis.abuUpload = {files: files.map(f => ({...f, parts: [], got: 0}))};
  return 'ok';
}`;

const PIECE = `function(i, data) {
  const up = globalThis.abuUpload, f = up && up.files[i];
  if (!f) return -1;
  const bin = atob(data), bytes = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
  f.parts.push(bytes);
  f.got += bytes.length;
  return f.got;
}`;

const COMMIT = `function() {
  const up = globalThis.abuUpload;
  delete globalThis.abuUpload;
  if (!up || up.files.some(f => f.got !== f.size)) return 'incomplete';
  // the input may have changed while the files travelled
  if (!this.isConnected || this.type !== 'file' || this.matches(':disabled') || this.webkitdirectory || (up.files.length > 1 && !this.multiple)) return 'changed';
  const list = new DataTransfer();
  for (const f of up.files) list.items.add(new File(f.parts, f.name, {type: f.type, lastModified: f.modified}));
  this.files = list.files;
  this.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
  this.dispatchEvent(new Event('change', {bubbles: true}));
  return 'ok';
}`;

const CLEAR = `function() { delete globalThis.abuUpload; }`;

const BEGIN_FAILS: Record<string, string> = {
  not_input: "that element isn't a file input",
  disabled: "that file input is disabled",
  directory: "that input picks a folder, which abu can't upload",
  single: "that file input takes one file",
};

/** The advice that the browser's switch is there to turn on, if this copy has one (a copy the browser updates doesn't). */
async function orSwitch(): Promise<string> {
  const install = await chrome.management.getSelf().then((i) => i.installType as string, () => "other");
  return updatesItself(install) ? "" : ", or turn on “Allow access to file URLs” for the extension";
}

/** Refuses, before anything is sent, an upload that has no way through: the host didn't offer the files, or they are too many or too big. */
export async function checkPlan(plan: Plan | undefined): Promise<Plan> {
  if (!plan || hostApi() < HOST_API) fail("upload_denied", `this abu can't send a file's contents to the extension: update abu${await orSwitch()}`);
  if (!plan!.token) {
    const mb = Math.round(plan!.limit / (1024 * 1024));
    fail("upload_denied", `that is more than an upload can carry without file access: at most ${plan!.max_files} files and ${mb} MiB together${await orSwitch()}`);
  }
  return plan!;
}

/**
 * Reads the files from the host and puts them in the input `t` names. `recheck` runs once everything has arrived,
 * right before the input is touched, and `sent` marks the point after which a failure may have changed the page.
 */
export async function attach(tab: number, t: el.Target, plan: Plan, recheck: () => Promise<void>, sent: () => void) {
  const begun = await el.callOn<string>(tab, t, BEGIN, [plan.files]);
  if (begun !== "ok") fail(begun === "directory" ? "unsupported_page" : "bad_request", BEGIN_FAILS[begun] ?? "that element can't take files");
  try {
    for (const [i, f] of plan.files.entries()) {
      for (let offset = 0; ;) {
        const piece = await ask<{ data: string; eof: boolean }>("upload.read", { token: plan.token, file: i, offset });
        const got = await el.callOn<number>(tab, t, PIECE, [i, String(piece.data)]);
        if (got < 0 || got > f.size) fail("upload_denied", "the page changed while the file was being sent");
        if (piece.eof) break;
        if (got <= offset) fail("internal", "the host sent an empty piece");
        offset = got;
      }
    }
    await recheck();
    sent();
    const done = await el.callOn<string>(tab, t, COMMIT);
    if (done !== "ok") fail("upload_denied", "the page changed while the file was being sent", "no");
  } catch (e) {
    await el.callOn(tab, t, CLEAR).catch(() => {});
    throw e;
  }
}
