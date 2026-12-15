// Which side needs updating: an unpacked extension must be abu's exact build, a store one only has to fit the API.
//   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const src = new URL("../src/", import.meta.url).pathname;
const bundle = await build({
  entryPoints: [src + "compat.ts"], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent",
});
const { update, updatesItself, API } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));

const about = { api: API, min_ext_api: 0, build: "0.1.0 build aaaaaaaaaaaa" };

test("an unpacked extension must be the build abu ships", () => {
  assert.equal(update(about, "0.1.0 build aaaaaaaaaaaa", "development"), "none");
  assert.equal(update(about, "0.1.0 build bbbbbbbbbbbb", "development"), "extension");
  assert.equal(update(about, "0.1.0 build bbbbbbbbbbbb", "other"), "extension"); // an install type it can't place counts as unpacked
});

test("a store extension only has to fit the API, whatever its build", () => {
  assert.equal(update(about, "0.1.0 build bbbbbbbbbbbb", "normal"), "none");
  assert.equal(update(about, "0.1.0 build bbbbbbbbbbbb", "admin"), "none");
  assert.ok(updatesItself("normal") && updatesItself("admin") && !updatesItself("development") && !updatesItself("sideload"));
});

test("an extension older than abu's minimum needs updating, store or not", () => {
  const strict = { ...about, min_ext_api: API + 1 };
  assert.equal(update(strict, about.build, "normal"), "extension");
  assert.equal(update(strict, about.build, "development"), "extension");
});

test("an abu older than the extension's minimum needs updating, store or not", () => {
  assert.equal(update(about, about.build, "normal", API, API + 1), "abu");
  assert.equal(update(about, about.build, "development", API, API + 1), "abu");
  assert.equal(update({ build: about.build }, about.build, "normal", API, 1), "abu"); // an abu that sends no api counts as 0
  assert.equal(update({ build: about.build }, about.build, "normal", API, 0), "none");
});

test("nothing is flagged before abu has introduced itself", () => {
  assert.equal(update(null, "x", "development", API, API + 5), "none");
});
