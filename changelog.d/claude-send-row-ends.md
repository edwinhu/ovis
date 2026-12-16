### Fixed
- A chat message to Claude Code is sent instead of being left pasted in Claude's box as "Not confirmed" when it ends in
  a space (a phone keyboard leaves one after the last word), when Claude wraps it onto a second row at its own row
  width (a long sentence or path on a phone's narrow pane), or when the status line under the box counts up between
  the reads before the Enter. The server log's `submit.refused` line now carries the refusal's message and, where
  several checks share one, which check refused.
- Sending a message again after "Not confirmed", or Send anyway over Claude Code's box when it already holds exactly
  that message, presses only its Enter instead of pasting a second copy after it, so Claude gets the message once.
