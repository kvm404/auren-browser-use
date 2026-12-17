# Privacy policy: Auren Browser Use (abu)

Last updated: 2026-12-15

Auren Browser Use is a browser extension plus a small local program called `abu`. Together they let AI agents and
tools that you run on your own computer work in your browser: read a page, click, type, take a screenshot.

**The short version**

- The extension and `abu` make no network requests. Nothing is sent to the developer or to any server of ours.
- There are no accounts, analytics, advertising or tracking, and the extension runs no remote code.
- Page content, tab addresses and your profile's email address go from the extension to the `abu` program on
  the same computer, and from there only to the agents and tools you connected to it.
- What those agents do with what they read is up to them. See "Agents you connect" below.

## What the extension can see

The extension has access to what a browser extension with the `debugger` and `tabs` permissions can reach. It uses
that access only when a local agent asks for it, and only in tabs that agent works in.

| What | Used for |
|---|---|
| The text, structure and screenshots of a page the agent works in | Letting the agent read the page and decide what to do. abu's snapshot, inspect and typing tools never return the value of a password field. |
| The address and title of your open tabs | Letting the agent find, reopen or claim the page it needs. This includes tabs the agent didn't open. |
| Mouse and keyboard input the agent sends, and the page's reaction to it | Clicking and typing for the agent, and checking that the input reached the right element. |
| Downloads that start while an agent holds a tab | Telling the agent that a download produced a file (name, path, size). A download that starts while no agent holds any tab is ignored; while one does, a download you start yourself can't be told apart and is reported too. |
| The email address of the profile signed in to your browser | Telling your browser profiles apart when several are open (for example Work and Personal). |

A program that uses abu's local socket directly (the MCP server that agents use doesn't offer this) can also run its
own JavaScript in a tab it holds, which can read whatever the page can, a password field included.

A page can contain anything: messages, banking pages, documents. The extension does not filter by topic. You decide
which pages an agent may work on, and you can keep it away from sites with the block list (below).

## Where the data goes

The extension talks to exactly one program: the `abu` host on your computer, through Chrome's native messaging. It
does not contact any website or server of its own.

`abu` passes what an agent asked for to the agent's own connection. Agents connect to `abu` through a Unix socket
in your user's runtime folder, readable only by your account. Nothing listens on the network.

The developer receives no data. There is no server, no telemetry and no crash reporting.

## Agents you connect

abu is a tool for agents; it is not the agent. When you connect an agent, such as a coding assistant or a voice
assistant, that agent receives the page content it asks for, and what it does next is governed by that
agent's own terms and privacy policy. Many agents send what they read to a model provider on the internet.
abu cannot see or limit that, so connect only agents you trust with the pages you point them at.

What abu does give you:

- a **block list** and an optional **allow list** of sites in `~/.config/abu/config.toml`: abu refuses to read or
  act on a blocked site, in any tab or frame;
- file uploads **only from folders you name** (`upload_dirs`): when an agent asks, abu reads the file there and
  hands its contents to the extension, which puts it in the page you pointed the agent at (if you turned on the
  browser's "Allow access to file URLs", the browser reads it itself). Nothing else reads files, and nothing leaves
  your computer except what that page then does with the file;
- tabs an agent can use **only if it opened or claimed them**, and it never closes tabs you opened;
- Chrome's own "started debugging this browser" bar while an agent is attached, which you can cancel at any
  time. abu lets go of the page when the agent's turn ends or after 30 idle seconds.

## What is stored

- **In the browser:** one random value in the extension's local storage, used to tell which browser profile a
  connection comes from. Session storage holds which tab belongs to which agent session, counters for element
  references and the ids of downloads that started while an agent held a tab. It holds no page content, and Chrome clears it when
  the browser closes.
- **On your computer, by the `abu` program:** your settings file `~/.config/abu/config.toml` (written only by
  you or by `abu setup`), and a small status file in your runtime folder with the browser name, profile name,
  account email and start time of each connection. `abu` removes it when it stops, and the system clears the
  runtime folder at logout. `abu` keeps no log of page content or browsing.
- A screenshot is saved to disk only when you or an agent asks the `abu` command line to write one.

## What we do not do

We do not sell or transfer user data to third parties, outside of the approved uses of the Chrome Web Store
policy. We do not use or transfer data for purposes unrelated to the extension's single purpose. We do not use
or transfer data to judge creditworthiness or for lending.

## Your control

- Remove the extension on your browser's extensions page to stop all access to that browser.
- Take abu out of an agent's settings with `abu setup agent <name> --remove`.
- Stop an agent's access to a page at any time with the Cancel button on Chrome's debugging bar.
- Delete `~/.config/abu/` to remove your settings.

## Open source

The extension and `abu` are open source (MIT): https://github.com/kvm404/auren-browser-use. The extension you install
is built from that code, so you can check every claim above.

## Changes and contact

If this policy changes, the new version is published in the repository with a new date, and its history is in
git. Questions and reports: https://github.com/kvm404/auren-browser-use/issues
