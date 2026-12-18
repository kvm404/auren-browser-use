# Releases

A release is a tag `vX.Y.Z` on `main`. Pushing the tag runs `.github/workflows/release.yml`, which:

1. checks the tag against the version in `Cargo.toml` and `extension/manifest.json`;
2. checks, tests and builds the extension, runs `cargo test`, builds the release binary;
3. publishes a GitHub release with
   - `abu-vX.Y.Z-x86_64-linux.tar.gz`: the `abu` binary, `LICENSE` and `README.md` (built on Ubuntu 22.04, so it
     runs on any newer glibc),
   - `auren-browser-use-extension-vX.Y.Z.zip`: the extension for the Chrome Web Store, files at the top of the zip and
     the manifest without its `key` (the store gives the listing its own ID; the binary embeds the build with the key),
   - `SHA256SUMS`;
4. updates the AUR package `abu-bin` (`packaging/arch/PKGBUILD` with the release's version and checksum).

## Cutting one

```sh
# 1. Both versions to the new number, and Cargo.lock to match (the workflow builds with --locked)
$EDITOR Cargo.toml extension/manifest.json
cargo build
git add Cargo.toml Cargo.lock extension/manifest.json
git commit -m "Release 0.1.1"
git push                        # through a pull request if main is protected

# 2. Once that is on main
git tag v0.1.1 <commit> && git push origin v0.1.1
```

Only a commit of `main` is released: the workflow refuses a tag anywhere else. Watch it under Actions → release.

- **A step fails before "Publish the release":** nothing is public. Fix it, delete the tag
  (`git push origin :v0.1.1`, `git tag -d v0.1.1`) and tag again.
- **The release is published but the `aur` job failed:** re-run only that job (the run's page → Re-run failed jobs).
  It uses the checksum of the binary that was built, and it won't put an older version over a newer one.
- **A published release with a mistake in it is not redone:** make the next version.

`extension/manifest.json`'s `version` is what the Web Store sees, and each upload needs a higher number than the
last, so bump it for every release even when the extension's code did not change.

## One-time setup

- **Tags.** Add a ruleset (Settings → Rules) that lets only you create `v*` tags and forbids moving or deleting
  them, so a release's tag can't be pointed somewhere else later.
- **AUR.** The `aur` job needs the secret `AUR_SSH_KEY` (Settings → Secrets and variables → Actions): a private
  key whose public half is on the AUR account that will own `abu-bin`. The first push creates the package. Without
  the secret the job ends with a warning and the release is still published.
- **A new permission.** When a release changes what the extension asks for, get the store copy approved before
  tagging: the new abu may tell people to use something the old store copy doesn't offer yet. Build the store zip
  from the merged commit the way the workflow does (the manifest without its `key`). Ask only for what the code
  uses: the store rejected 0.1.2 for `activeTab`, added only to make the browser show a switch.
- **Host first.** When a change needs both sides (uploads, API 2), release abu first and submit the extension
  after: a new abu works with the old store copy (it only can't upload yet, and says so), while a new extension
  with an old abu refuses ("update abu"). That also lets the reviewer run it against the real release.
- **A release without a store submission.** When only abu changed, the store keeps its copy, which works with the new
  abu as long as the API matches (0.1.1 with 0.1.2's abu). 0.1.2 itself was never tagged: the store rejected it, and
  its fixes are in 0.1.3.
- **Deferred publishing.** When the extension must not reach people before something else is ready, submit the
  store zip with *Defer publishing* and press Publish when it is.
- **Chrome Web Store.** Upload `auren-browser-use-extension-vX.Y.Z.zip` in the developer dashboard
  (docs/store-listing.md). The store's ID for the listing is `bmmgmgfkcpleokihmkckkpmfkipageam`; abu accepts it
  next to the pinned ID of unpacked installs (`src/identity.rs`). Submit a version only after an abu release that
  knows the store's ID (0.1.1 or later) exists: a reviewer's `abu setup` has to recognise the store install.

## Not covered

Only Linux x86_64 is built. Other platforms need their own build and the socket and setup work in
docs/architecture.md ("macOS") first.
