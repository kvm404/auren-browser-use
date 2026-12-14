# Field report: an agent session on Kaggle (2026-12-14)

What an agent (Claude Code, over MCP) ran into while using abu in Helium to edit, run and check a Kaggle notebook.
The numbers come from the session log. The extension hadn't been reloaded before the session, so what ran may be
older than the source. All five points were checked against the source at `5ab1727` and still apply there. That is
a reading of the code, not a re-test: reload the extension and run the steps below to confirm.

436 abu calls, 7 returned an error.

## 1. Cross-site iframes block real work

Kaggle's notebook editor and notebook viewer keep the cells in a cross-site iframe, so the main content of both
pages can't be read, scrolled or clicked.

Steps:
1. Open a Kaggle notebook in the editor.
2. `snapshot`: the cells and their outputs aren't in it.
3. `scroll {x, y}` over the cells: `unsupported_page: that is inside a cross-site frame, which abu can't check or
   act in` (`extension/src/element.ts:276`).
4. `scroll {ref}` on a scrollable element behind the frame: `not_hit`, `covered_by` the iframe.

The agent fell back to raw CDP from another tool: script to find the frame's URL and read outputs, wheel events to
scroll, and a taller viewport for screenshots.

Status: known and deferred (ADR 0008, Phase 2 plan in `HANDOFF.md`). This is a concrete case for it, beyond the
payment and captcha frames the ADR names.

## 2. No plain sleep

`wait` requires `text` (`src/mcp.rs:108`). To let a long job run, the agent waited for strings that never appear
(`zzz-wait`, `zzz-still-running`): 38 of its 77 `wait` calls.

Suggestion: make `text` optional, so `wait {tab, seconds}` just waits. The 60 s cap also meant many calls in a row.

## 3. Observations are large on app pages

`navigate` returns the whole page, mostly Kaggle's sidebar: median about 7,800 characters, largest 18,600, over 24
calls. `wait` and `click` results add more (largest 25,000 and 9,000).

The protocol already has `observe: false` for `input.click`, `input.type` and `input.press`
(`docs/protocol.md:277`), but the MCP tools don't list it, and `page.navigate` doesn't take it.

Suggestion: expose `observe` on the MCP tools and accept it on `navigate`.

## 4. A tab the agent didn't open by its own action became held

A link in a tab the session held opened a new notebook editor tab while the agent was sending that tab no input
(most likely a click by the user). The session got `tab.opened`, and `tabs` showed the new tab as held, `claimed`.

Status: intended by ADR 0010, which makes such tabs non-closable. It doesn't discuss whether a tab from the
user's own click should be held at all. `adopt` (`extension/src/tabs.ts:447`) also moves the new tab into the
session's tab group.

Suggestion: adopt a page-opened tab only if the session's own input was just delivered to the opener.

## 5. "It was stopped" with `applied: "unknown"`

A `click` on a page that was updating live returned `stale_ref: the element changed right before the input; it was
stopped: take a new snapshot`, with `applied: unknown` (`extension/src/element.ts:469`).

`unknown` is intended (`docs/protocol.md`, the `expect` guards: part of the input may have reached the page), but
"it was stopped" reads as "nothing happened", so the caller can't tell whether a retry is safe.

Suggestion: say it in the message, for example "the element changed while the click was being sent; part of it may
have reached the page, check before retrying".

## Errors that weren't abu's fault

- Two `stale_ref`s from the agent reusing a ref from an earlier page or tab.
- One `stale_ref` on a ref that went stale on a live-updating page, as designed.

## What worked well

- All 5 notebook uploads with `upload` worked first time.
- The diff after each action surfaced Kaggle's own draft-save errors without a separate read.
