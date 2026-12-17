import { AbuError } from "./errors";

/** The native port to `abu host`: send responses and events. Set by background.ts once connected. */
let sender: ((msg: unknown) => void) | null = null;

/** Requests this extension has made of the host and not had answered, by id (the host answers with the same id). */
const calls = new Map<number, (answer: { result?: unknown; error?: { code: string; message: string } } | null) => void>();
let nextCall = 1;

export const setSender = (s: ((msg: unknown) => void) | null) => {
  sender = s;
  if (!s) for (const done of [...calls.values()]) done(null); // the host went away: nothing will answer
};

/** Pushes an event. `session` routes it to that session's connections; without it, to every connection. */
export function emit(event: string, params: Record<string, unknown>, session?: string) {
  const msg: Record<string, unknown> = { event, params };
  if (session) msg.session = session;
  sender?.(msg);
}

/** Asks the host for something (docs/protocol.md, "Host ↔ extension") and waits for its answer. */
export function ask<T = any>(method: string, params: Record<string, unknown>, ms = 30_000): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!sender) return reject(new AbuError("not_connected", "the link to abu is down"));
    const id = nextCall++;
    const timer = setTimeout(() => {
      calls.delete(id);
      reject(new AbuError("timeout", "abu didn't answer in time"));
    }, ms);
    calls.set(id, (a) => {
      clearTimeout(timer);
      calls.delete(id);
      if (!a) reject(new AbuError("not_connected", "the link to abu went down"));
      else if (a.error) reject(new AbuError(a.error.code, a.error.message));
      else resolve(a.result as T);
    });
    sender({ id, method, params });
  });
}

/** Hands the host's answer to whoever asked. False when the message isn't an answer to one of our asks. */
export function answered(msg: { id?: unknown; method?: unknown; result?: unknown; error?: any }): boolean {
  if (msg.method !== undefined || typeof msg.id !== "number") return false;
  const done = calls.get(msg.id);
  if (!done) return false;
  done(msg as { result?: unknown; error?: { code: string; message: string } });
  return true;
}
