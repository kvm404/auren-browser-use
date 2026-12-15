// Drives the extension's popup page over the DevTools protocol, for test_popup.py (Node 22+: global WebSocket).
//   node popup.mjs <user-data-dir> <extension id> <steps.json>
// Steps run in one popup tab, in order:
//   {"text": true}                          → prints {"text": <body innerText>}
//   {"href": "<css selector>"}              → prints {"text": <the link's address>} ("" if there is none)
//   {"click": "<css selector>"}             → clicks it (fails if missing)
//   {"wait": "<text>", "gone"?: true}       → until the body shows (or no longer shows) the text, 10 s at most
//   {"shot": "<png path>", "dark"?: bool}   → screenshot of the popup at its own size
//   {"stopWorker": true}                    → stops the extension's service worker, as an idle one is stopped
// `{"fixture": {...state}}` as the first step answers the popup's state requests with that object instead
// of the service worker's (to draw states a test browser can't reach, like a missing host).
import { readFileSync, writeFileSync } from "node:fs";

const [udd, id, stepsFile] = process.argv.slice(2);
const steps = JSON.parse(readFileSync(stepsFile, "utf8"));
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

const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId: s } = await send("Target.attachToTarget", { targetId, flatten: true });
const cdp = (method, params) => send(method, params, s);
const js = async (expression) => (await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 360, height: 600, deviceScaleFactor: 2, mobile: false });

let i = 0;
if (steps[0]?.fixture) {
  const f = JSON.stringify(steps[0].fixture);
  await cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `{ const f = ${f}; const real = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (m) => m && m.popup === "state" ? { result: f } : real(m); }`,
  });
  i = 1;
}
await cdp("Page.navigate", { url: `chrome-extension://${id}/popup.html` });
await new Promise((r) => setTimeout(r, 1200));

const until = async (test) => {
  const end = Date.now() + 10_000;
  while (!(await js(test))) {
    if (Date.now() > end) throw new Error(`timed out: ${test}`);
    await new Promise((r) => setTimeout(r, 150));
  }
};

for (const step of steps.slice(i)) {
  if (step.text) console.log(JSON.stringify({ text: await js("document.body.innerText") }));
  if (step.href) console.log(JSON.stringify({ text: await js(`document.querySelector(${JSON.stringify(step.href)})?.href ?? ""`) }));
  if (step.click) {
    const ok = await js(`(() => { const e = document.querySelector(${JSON.stringify(step.click)}); if (!e) return false; e.click(); return true; })()`);
    if (!ok) throw new Error(`no element ${step.click}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  if (step.wait) {
    const has = `document.body.innerText.includes(${JSON.stringify(step.wait)})`;
    await until(step.gone ? `!${has}` : has);
  }
  if (step.stopWorker) {
    const worker = async () => (await send("Target.getTargets")).targetInfos.find((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${id}/`));
    const { targetId: old } = await worker();
    await send("Target.closeTarget", { targetId: old });
    for (const end = Date.now() + 10_000; (await worker())?.targetId === old; ) {
      if (Date.now() > end) throw new Error("the service worker didn't stop");
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  if (step.shot) {
    await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: step.dark ? "dark" : "light" }] });
    await new Promise((r) => setTimeout(r, 250));
    const h = await js("Math.ceil(document.documentElement.getBoundingClientRect().height)");
    const { data } = await cdp("Page.captureScreenshot", { clip: { x: 0, y: 0, width: 360, height: h, scale: 1 } });
    writeFileSync(step.shot, Buffer.from(data, "base64"));
  }
}
await send("Target.closeTarget", { targetId });
ws.close();
