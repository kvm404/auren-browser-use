/** The site lists and limits the host sends (policy.set). Until they arrive, nothing may be acted on. */
export interface Policy {
  allow: string[];
  block: string[];
  upload_dirs: string[];
  idle_detach: number;
  /** Draw the agent's cursor in pages it acts on (cursor.ts). */
  cursor: boolean;
}

let policy: Policy | null = null;
let api = 0;

/** A host pattern as the URL parser sees hosts (IDN to punycode, case, trailing dot). Unparseable patterns
 * are refused: dropping one could widen an allow list. */
export function host(pattern: string): string {
  const h = new URL("http://" + pattern).hostname.replace(/\.$/, "");
  if (!h || h.includes("/")) throw new Error("bad host pattern");
  return h;
}

/** `hostApi` is the API number of the abu that sent the policy (docs/protocol.md, "Versions"): 0 when it doesn't say. */
export const setPolicy = (p: Policy | null, hostApi = 0) => {
  policy = p && { ...p, allow: p.allow.map(host), block: p.block.map(host) };
  api = p ? hostApi : 0;
};
export const getPolicy = () => policy;
export const hostApi = () => api;

/** Whether a page at `url` may be acted on: http(s) and about:blank only, block wins, a non-empty allow limits. */
export function allows(url: string): boolean {
  if (!policy) return false;
  if (url === "about:blank") return true;
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    host = u.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  const covers = (pat: string) => host === pat || host.endsWith("." + pat);
  if (policy.block.some(covers)) return false;
  return policy.allow.length === 0 || policy.allow.some(covers);
}
