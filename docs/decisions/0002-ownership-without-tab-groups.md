# 0002: Track tab ownership in the extension, not with tab groups

Date: 2026-12-08. Status: accepted.

**Context.** OBU makes a session a tab group. `chrome.tabs.group` fails in `--app` windows ("Grouping is not
supported by tabs in this window", experiment E2), so web apps like Discord and WhatsApp can't be used.

**Decision.** The extension keeps `tabId → {session, how: opened | claimed}` in `chrome.storage.session`.
Only `opened` tabs can be closed; claimed tabs are released. Tab groups are not used at all (amended below).

**Consequences.** Works in every window type. The user can't see which tabs are the agent's from the tab
strip; the TUI status screen and `abu tabs` show it. The record dies with the browser, like tab ids do.

**Amended 2026-12-11.** Tab groups are now used, to show which tabs agents work in: a tab a session opens or
claims goes into a group named for its job (architecture.md, Tabs and ownership), so the tab strip shows it.
Ownership is still the record above, and is never derived from groups: moving a tab into or out of a group neither
gives nor takes a hold. Windows that can't hold groups (app and popup windows) work the same without one, and a tab
in a group of the user's own stays in it.

See also 0010: a tab a page opens is held as claimed, not opened.
