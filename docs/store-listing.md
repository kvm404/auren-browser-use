# Chrome Web Store listing

Text for the developer dashboard, written against the code as of 2026-12-15. The privacy policy is
[PRIVACY.md](../PRIVACY.md).

## Before submitting

These are not all done yet:

0. **Submit only after abu 0.1.1 is released.** The reviewer notes below have the reviewer run `abu setup` with the
   store's build installed, and only abu 0.1.1 or later accepts the store's extension ID. Then upload that
   release's `auren-browser-use-extension-v0.1.1.zip` over the draft (the store needs a version higher than the
   0.1.0 draft) and submit.
1. **A way to get the `abu` program.** Done: the GitHub release and the AUR package `abu-bin` (v0.1.0). The links
   below point to them; check they still match the newest release when you submit.
2. **The extension ID.** Done: the store assigned `bmmgmgfkcpleokihmkckkpmfkipageam` (its package has no `key`,
   which the release workflow removes from the store zip). abu accepts it next to the pinned ID of unpacked installs.
3. **Screenshots**, 1280x800, at least one (up to five). Suggested: a page with the agent's cursor and the popup
   showing its tab; the setup screen (`abu`); `abu doctor` all green.
4. **A small promo tile**, 440x280 (optional, but listings without one are shown less).
5. **The manifest `description`** must equal the summary below (the store takes it from `manifest.json`). Done:
   the summary below is the manifest's text. The popup's "not set up" notice links to the quick start (abu 0.1.1).
6. **The privacy policy URL**: `https://github.com/kvm404/auren-browser-use/blob/main/PRIVACY.md` (merged).

## Store listing tab

**Name:** Auren Browser Use (the manifest's `name`)

**Summary** (132 characters at most; the store takes it from `description` in `manifest.json`, 115 here):

> Lets Auren and local agents work in this browser profile through the abu host. Talks only to the local abu program.

**Category:** Developer Tools

**Language:** English

**Detailed description** (plain text, the store does not render markdown):

```
Auren Browser Use lets AI agents and tools that you run on your own computer work in the browser you already use: read a page, click, type, scroll, take a screenshot, handle a dialog. It works in your real, signed-in browser and profiles, in normal tabs and in web-app windows.

It is the browser layer for Auren, a voice desktop assistant, and it also works with any agent that speaks MCP (Claude Code, Codex and others) and with a command line.

IT NEEDS A SECOND PIECE
This extension only talks to a small free program called abu, which runs on your computer. Without abu it does nothing. Get abu and a short setup guide here: https://github.com/kvm404/auren-browser-use#quick-start (Arch: `yay -S abu-bin`; any x86_64 Linux: https://github.com/kvm404/auren-browser-use/releases/latest). Source for both: https://github.com/kvm404/auren-browser-use
abu currently supports Linux. macOS and Windows are not supported yet. Works with Chrome, Chromium, Brave, Vivaldi, Edge and other Chromium browsers.

HOW IT WORKS
- The extension uses the browser's debugging interface only in tabs an agent is working in, to read the page's accessibility tree and to send real mouse and keyboard input.
- Every action is checked: abu verifies the element right before the input is sent and reads the result back after, so a click that landed somewhere else or text that did not arrive is reported, not guessed.
- It talks to exactly one thing, the abu program on your computer, through the browser's native messaging. It makes no network requests of its own.

YOU STAY IN CONTROL
- An agent can only use tabs it opened or that you handed to it, and it never closes a tab you opened.
- A block list and an optional allow list of sites: abu refuses to read or act on a blocked site, in any tab or frame.
- File uploads only from folders you name.
- The browser's own "started debugging this browser" bar is shown while an agent is attached, with its Cancel button. abu lets go when the agent's turn ends or after 30 idle seconds.
- Password field values are never given to an agent.

PRIVACY
No accounts, no analytics, no tracking, no remote code. The developer receives no data. Page content goes to the abu program on your computer and from there only to the agents you connect. What an agent does with it is governed by that agent's own privacy policy, so connect only agents you trust with the pages you point them at. Full policy: https://github.com/kvm404/auren-browser-use/blob/main/PRIVACY.md
```

## Privacy practices tab

**Single purpose:**

> Let AI agents and tools that the user runs on their own computer read and operate the user's browser tabs, through
> the user's local abu program.

**Permission justifications** (one box per permission; every one below is used by the code):

| Permission | Justification |
|---|---|
| `debugger` | The core feature. On tabs an agent is working in, it reads the accessibility tree, sends real mouse and keyboard input, takes screenshots and answers JavaScript dialogs, through the DevTools protocol. It attaches only while an agent works in that tab and detaches when the agent's turn ends or after 30 idle seconds. |
| `nativeMessaging` | Connects to the local `abu` program, the only thing the extension talks to. |
| `tabs` | Lists the open tabs (address and title) so an agent can find the page it needs, and opens, claims, activates and closes the tabs an agent works in. |
| `webNavigation` | Tells when a page has finished loading or failed to load, so abu reports the page after it settled. |
| `downloads` | Reports a file that an agent's own click started (name, path, size, state) so the agent can use it. Downloads the user starts are ignored. |
| `alarms` | A 30-second alarm that reconnects the extension to the local abu program after the browser suspends the extension's service worker. |
| `storage` | Session storage: which tab belongs to which agent session, and element reference counters, so they survive a service-worker restart. Local storage: one random value that tells which browser profile a connection comes from. No page content is stored. |
| `tabGroups` | Puts the tabs an agent opened in a named, coloured tab group so the user can see which ones they are. |
| `identity` and `identity.email` | Reads the signed-in profile's email address so abu can tell several browser profiles apart (for example Work and Personal). It stays on the computer and is shown by abu's own status commands. |
| `favicon` | Shows site icons in the extension's popup list of tabs an agent is using. |

**Host permissions:** none. **Remote code:** no.

**Data usage** (what the dashboard asks; my reading of its categories, check it against the form when you fill it in):

| Category | Declare? | Why |
|---|---|---|
| Website content | yes | Text, structure and screenshots of pages an agent works in, passed to the local abu program. |
| Web history | yes | Addresses and titles of open tabs, passed to the local abu program. |
| User activity | yes | The mouse and keyboard input an agent sends, and the page's reaction to it. |
| Personally identifiable information | yes | The profile's email address. |
| Authentication information | no | Password field values are never returned. |
| Location, health, financial, personal communications | no, by the extension itself | It does not look for them, but a page an agent works in can contain them; the policy says so. |

Then tick all three certifications (no selling or transfer to third parties outside approved uses; no use for
unrelated purposes; no use for creditworthiness). They match PRIVACY.md.

## Notes for the reviewer

> The extension is the browser half of a local tool and shows nothing useful alone. It connects through native
> messaging to the `abu` program (source: https://github.com/kvm404/auren-browser-use, MIT) which the user installs
> separately; while abu is missing, the popup says "abu isn't set up for this browser" and shows the command `abu setup`.
> To see it work: install abu (`yay -S abu-bin`, or the tarball from https://github.com/kvm404/auren-browser-use/releases/latest, with `abu` on the PATH),
> run `abu setup <browser>`, then `abu ls` lists the connected profile, `abu open https://example.com` opens a tab,
> `abu snapshot <tab> -i` prints its elements and `abu click <tab> <ref>` clicks one. The `debugger` permission is
> the core of the extension and is used only in tabs an agent opened or was handed, never in the background on
> other tabs. We can supply a screen recording of this on request.
