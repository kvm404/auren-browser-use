# 0004: Snapshots from the accessibility tree, with durable refs and no fuzzy fallback

Date: 2026-12-08. Status: accepted.

**Context.** Agents act on refs from a snapshot. Options: a DOM walk in an injected script (Playwright MCP,
mcp-chrome) or CDP `Accessibility.getFullAXTree` (agent-browser, Playwriter, DevTools MCP). See
docs/research/prior-art.md.

**Decision.** Build the snapshot from `Accessibility.getFullAXTree` per frame, plus a small pass for
clickable elements without a role. Refs are minted per `(frame, loaderId, backendNodeId)` from a per-tab
counter; a role or name change mints a new ref. A ref whose node is gone is `stale_ref`: no role+name
fallback, because Auren's confirmations are bound to "this exact element".

**Why.** Blink's own role and name computation is more accurate than anything we'd write, pierces shadow
DOM, leaves nothing in the page, and is less code.

**Consequences.** Reading needs the debugger attached (the "started debugging" bar shows during a turn and
goes at `turn.end`). Large pages give large AX trees; the extension trims them before anything leaves the
browser.

**Amended 2026-12-10.** An action without `expect` now follows a re-render: when its ref's node is gone and
exactly one element in the same frame has the same role and name, the action uses it and the result says
`retargeted: true` with the new ref. Zero or several matches, text-named or unnamed refs, read-only calls and
any action with `expect` still fail `stale_ref`, so confirmations stay bound to the exact element.
