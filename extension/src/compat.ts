/**
 * Whether this extension and the abu it talks to fit each other (docs/protocol.md, "Versions"). `API` rises when the
 * messages between them change; `MIN_HOST_API` is the oldest abu API this extension still works with. Rust has the
 * same rules in setup.rs (`fit`).
 */
export const API = 2;
export const MIN_HOST_API = 0;

/** What abu says about itself in policy.set. A field an older abu doesn't send counts as 0. */
export interface About { api?: number; min_ext_api?: number; build?: string }

/**
 * An extension from the store (or installed by policy) updates itself on the browser's schedule, so it need only fit
 * abu's API. An unpacked one updates only when its files are reloaded, so it must also be the exact build this abu
 * ships. `chrome.management.getSelf().installType` says which.
 */
export const updatesItself = (install: string) => install === "normal" || install === "admin";

export type Update = "none" | "extension" | "abu";

/** Which side needs updating, if one does. `about` is null until abu has introduced itself. */
export function update(about: About | null, build: string, install: string, api = API, minHost = MIN_HOST_API): Update {
  if (!about) return "none";
  if (minHost > (about.api ?? 0)) return "abu";
  if (api < (about.min_ext_api ?? 0)) return "extension";
  if (!updatesItself(install) && about.build && about.build !== build) return "extension";
  return "none";
}
