import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url)));

// The Web Store rejected a build for asking for activeTab only to make the browser show the "Allow access to
// file URLs" switch (policy: nothing requested that the code doesn't use). Nothing here may be there for that.
test("the manifest asks for no permission that is only there for file access", () => {
  assert.ok(!manifest.permissions.includes("activeTab"));
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
});
