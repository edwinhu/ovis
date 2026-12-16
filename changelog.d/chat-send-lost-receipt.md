### Fixed
- A chat message whose connection dropped after it left, before the pane's confirmation came back
  (a server restart, a phone waking on a dead connection), no longer shows "Not confirmed" when the
  pane took it: the reconnected page asks the server about that message, which types nothing, and
  clears it from the box. A message the server has no record of still shows "Not confirmed".
