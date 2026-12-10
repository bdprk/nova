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

## Driving it with the CDP harness

Preconditions:

- `run --feature=chat` starts the stub model and registers the `verify` account.
- The active conversation is open; `#input` and `#sendBtn` are visible.

- **Send.** Set `#input` to `hello`, dispatch `input`, click `#sendBtn`. The
  button disables and the activity indicator appears.
- **Wait for a committed entry.** Wait for
  `.message.assistant[data-entry-id] .prose` whose text contains
  `OK from the verification stub.` Do not accept `#streamingMessage` or a
  `.message.assistant .prose` without `data-entry-id`; that is live text, not
  the committed answer.
- **Persist.** Read `localStorage.getItem("nova.active")`, set
  `window.__novaReload = true`, reload the page, and wait for `#newChat`. The
  user bubble containing `hello` and the committed assistant prose must both
  still exist.
- **API proof.** From the page, fetch
  `/api/conversations/<id>/messages?limit=20` and require a `pi.user` entry
  containing `hello` and a `pi.assistant` entry containing the stub answer.
  The helper records both kinds in `evidence.json`.
- **Approval path (separate).** Use `npm run test:live:tools` with
  `NOVA_LIVE_*` set; it drives a real `edit_file` call, kills the backend while
  parked, restarts it, and decides the approval. That test proves the durable
  approval path; the chat helper does not fake it.

## Gotchas

- A fresh install with no provider returns `503 model_not_configured`; the
  helper supplies a stub, but a manual instance must supply a provider.
- `#sendBtn` stays disabled while the input is empty; dispatch the `input` event
  after setting `.value`, or the click does nothing.
- A tool call that parks on an approval keeps the turn running. The approval bar
  is in the composer footer (`#approvalBar`), outside the transcript, and it
  shows the first pending item from the account-global list. Do not expect a
  per-conversation bar.
- `edit_file` always gates; `write_file` gates only when overwriting an existing
  file; `run_command` gates only when policy returns `ask` (the default policy
  allows it). An approval expires after 24 hours and is marked `expired`.
- The web client renders tool results, not tool-call arguments; a “shows tool
  calls” test should assert a `.tool-message`/`pi.tool-result` card.
- Group chats route a leading `@name` to that member and strip it before the
  prompt; do not assert the raw `@name` in the stored text.
- A reload can lose the last second of streamed text; the committed answer
  entry is the proof, not the visible partial text.
- `#newChat` is the sidebar “新对话” button, used as the app-shell ready marker.
