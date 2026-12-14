# 0012: A page-opened tab is the session's only right after its input

Date: 2026-12-14. Status: accepted. Refines 0010.

**Context.** 0010 gave every tab opened from a held tab to the session holding the opener. A session holds a tab
for a whole job, and the user can be using it too: in a field session, a tab the user opened by clicking a link
in a held tab turned up as the agent's, moved into its tab group, with no agent input anywhere near it.

**Decision.** `adopt` takes a new tab only when input the session sent reached the opener in the last 5 seconds:
a click, a key press, typed text, a drag, or a dialog answer. 5 s is Chrome's own limit for letting a page open a
window after an input. Scrolling, hovering, choosing an option and setting files don't count: they give the page no
such right. Releasing the tab forgets the input.

**Consequences.** A tab a page opens by itself (a timer, a redirect after `page.navigate`, `page.eval`) stays
the user's; an agent that needs it finds it in `tabs.list` and claims it. A user's click within 5 s of the
agent's input in the same tab is still taken for the agent's.
