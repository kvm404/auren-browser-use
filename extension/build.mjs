import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

mkdirSync("dist", { recursive: true });
// The build is stamped into the code (__ABU_BUILD__) and into version_name, from the sources. The code's own stamp
// is what counts: a browser can keep running an older service worker script under the new manifest (an
// unpacked extension whose files changed but whose version didn't), and only the code can say so.
const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
const sources = createHash("sha256").update(readFileSync("manifest.json"));
for (const f of readdirSync("src").sort()) sources.update(f).update(readFileSync(`src/${f}`));
const icons = readdirSync("icons").sort();
for (const f of icons) sources.update(f).update(readFileSync(`icons/${f}`));
const stamp = `${manifest.version} build ${sources.digest("hex").slice(0, 12)}`;
await build({
  entryPoints: ["src/background.ts", "src/popup.ts"],
  bundle: true,
  format: "iife",
  target: "chrome125",
  outdir: "dist",
  logLevel: "warning",
  define: { __ABU_BUILD__: JSON.stringify(stamp) },
});
for (const f of ["popup.html", "popup.css"]) copyFileSync(`src/${f}`, `dist/${f}`);
for (const f of icons) copyFileSync(`icons/${f}`, `dist/${f}`);
manifest.version_name = stamp;
writeFileSync("dist/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
