# Chat and tool loop

The composer sends a message into the active conversation, commits both sides
of the turn, and shows tool results and approvals inline. The same state
survives a reload.

## Sub-features

- `chat-send` sends text from `#input` and clears the composer.
- `chat-stream` streams assistant text and thinking into the transcript.
- `chat-persist` commits the user and assistant entries before the window reloads.
- `chat-stop` aborts the active run with the stop button.
- `chat-model` changes the model or thinking level for one conversation.
- `chat-approval` parks a file edit or a policy-`ask` command on the approval
  bar; the gate expires after 24 hours and is account-global, not conversation-scoped.
- `chat-tool` runs a tool call (memory, canvas, file, MCP) through the real
  harness and renders the tool result card; tool arguments are not displayed.

## How to get to it (user POV)

- Type in the composer at the bottom of the conversation and press Enter or the
  send button.
- Click `新对话` to start a new conversation; the rail switches the active bot.
- The CLI uses the same API: `npm run ask -- "..."`.
- A channel reply reaches the same conversation from Telegram/Discord/etc.

## Driving it

- `npm run test:agent` drives a whole turn against a stub model, including a
  `remember` tool call, and asserts the harness committed both turns and memory.
- `npm run test:live:tools` (opt-in, needs `NOVA_LIVE_*`) is the durable path:
  `edit_file` parks on an approval, the backend is killed and restarted, and the
  resumed run writes the file, records memory, and charges the ledger.
- `npm run test:telegram` closes the adapter loop against a local Bot API stub.

## Gotchas

- A fresh install with no provider returns `503 model_not_configured`; the stub
  tests supply one.
- `edit_file` always gates; `write_file` gates only when overwriting an existing
  file; `run_command` gates only when policy returns `ask`. An approval expires
  after 24 hours and is marked `expired`.
- The web client renders tool results, not tool-call arguments; assert a
  `.tool-message`/`pi.tool-result` card.
- Group chats route a leading `@name` to that member and strip it before the
  prompt; do not assert the raw `@name` in the stored text.
- A reload can lose the last second of streamed text; the committed answer
  entry is the proof, not the visible partial text.
