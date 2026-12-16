### Fixed
- A chat message sent at once to Claude Code while its answer streams in (or anything else redraws the rows above its
  input box) is typed and sent, instead of being refused as "the agent is waiting for an answer" or left pasted in
  Claude's box as "Not confirmed", where the next message was then refused for that draft. Only Claude's input box and
  the rows under it must hold still between the reads before the Enter.
