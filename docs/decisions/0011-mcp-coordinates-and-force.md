# 0011: MCP agents get coordinates by default, and force clicks

Date: 2026-12-10. Status: accepted. Supersedes the `mcp_coordinates` default and the "no script strategy over
MCP" part of architecture.md (Safety, Narrow agent surface) as written before this date.

**Context.** Agents work by ref, but canvases, maps and drawings have no refs, and with coordinates off by
default an agent there was stuck unless the user knew to edit config.toml. Pages also cover real buttons with
transparent overlays and sticky banners: abu's hit check rightly refuses a real click whose point lands on
something else, and an agent had no way past it short of closing what it couldn't see.

**Decision.** `mcp_coordinates` defaults to true: MCP `click`, `hover` and `scroll` take `x`, `y` and `drag`
takes `to_x`, `to_y`. `click` takes `force: true` for a ref, which clicks the element by script
(`element.click()`), the path trusted callers already had as `strategy: "script"`. The risks are bounded:

- Site lists still apply. A point lands in a frame that `frameAt` checks before anything is sent (blocked or
  unreadable frames are refused); a forced click resolves its ref with the same stale and frame checks and
  runs under the same guards.
- Results say what happened. Every point action reports what it hit (`hit` / `dropped_on`: role, name, ref if
  a snapshot named it), so a miss is visible instead of silent; a refused click says what covers the element
  (`covered_by`), and a forced one says `forced: true` and what it bypassed.
- Descriptions steer agents to refs first, points only where there is no ref, and force only after a normal
  click reports `not_hit`. Force needs a ref and a plain left click; it never applies to points.
- A visible agent cursor (in progress) shows the user where each point action lands.

Still not offered over MCP: `page.eval` / expressions, raw `strategy`, raw protocol calls, cookies, storage.

**Consequences.** `mcp_coordinates = false` in config.toml restores refs-only for users who want it. A forced
click sends no pointer events, so pages that check `isTrusted` or need pointerdown see only a `click`.
