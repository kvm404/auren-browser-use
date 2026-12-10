// Evaluates an expression in the extension's service worker over the DevTools protocol, for test_groups.py
// (Node 22+: global WebSocket). The browser needs --remote-debugging-port.
//   node sw.mjs <user-data-dir> <extension id> <expression>   → prints the awaited value as JSON
import { readFileSync } from "node:fs";

const [udd, id, expression] = process.argv.slice(2);
const [port, path] = readFileSync(`${udd}/DevToolsActivePort`, "utf8").trim().split("\n");
const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });

let next = 1;
const waiting = new Map();
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  const w = waiting.get(msg.id);
  if (!w) return;
  waiting.delete(msg.id);
  msg.error ? w.no(new Error(JSON.stringify(msg.error))) : w.ok(msg.result);
};
const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
  const i = next++;
  waiting.set(i, { ok, no });
  ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
});

const { targetInfos } = await send("Target.getTargets");
const sw = targetInfos.find((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${id}/`));
if (!sw) throw new Error("no service worker for the extension");
const { sessionId } = await send("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
console.log(JSON.stringify(r.result.value ?? null));
await send("Target.detachFromTarget", { sessionId });
ws.close();
