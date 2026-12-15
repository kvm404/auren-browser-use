# 0006: A pinned extension ID, installed unpacked, shipped inside the binary

Date: 2026-12-08. Status: accepted for Phase 1.

**Context.** The native messaging manifest must name the extension ID in `allowed_origins`. The extension is
for our team only; the Web Store needs the owner and is out of Phase 1.

**Decision.** `manifest.json` carries a fixed `key`, so the ID is the same on every machine. The built
extension is embedded in `abu` and unpacked to `$XDG_DATA_HOME/abu/extension/` by setup; the user loads it
once with Developer mode → Load unpacked.

**Consequences.** One file to distribute. Chrome may show a "developer mode extensions" notice. Publishing
to the Web Store later keeps the same ID only if the store item uses the same key.

**Update, 2026-12-15.** The store did not take the key: it assigned the listing its own ID,
`bmmgmgfkcpleokihmkckkpmfkipageam` (the package for the store has no `key`). Both IDs are now ours:
`allowed_origins` lists the pinned one and the store's, and abu finds the extension in a profile under either
(`EXTENSION_IDS` in `src/identity.rs`). Unpacked installs keep the pinned ID, so nothing changes for them.
