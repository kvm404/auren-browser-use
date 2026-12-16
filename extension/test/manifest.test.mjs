import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url)));

// Unpacked extensions always get "Allow access to file URLs". A store install gets the switch only if the
// manifest asks for file access in a way the browser counts, and activeTab is one: without it, no uploads.
test("a store install is offered file access", () => {
  assert.ok(manifest.permissions.includes("activeTab"));
});
