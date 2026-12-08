# Reference notes: Muse, Grok Bot, and Dots

These notes record what aedot learned from three product families. They are architecture observations, not copied code. Links point to the public repositories that were read while designing aedot.

## Muse / nanoMuse

- [`nano-muse/nanoMuse`](https://github.com/nano-muse/nanoMuse) is an open-source personal agent for many devices: phone, desktop, browser, and a self-hosted relay.
- Product shape: one agent with a name and identity; it acts rather than only answering, keeps working while the app is closed, remembers the user, and asks before anything irreversible.
- Capabilities: shell, browser, MCP servers, skills, and "Hands" that operate phone apps and computer windows through their screens.
- Trust boundary: destructive actions (delete, send, pay) pause for approval; login and CAPTCHA steps are handed to the person; permissions can be remembered once, for a chat, or always.
- Architecture lesson for aedot: a personal agent is a long-lived host, not a chat window. State and scheduled work must outlive the UI, and risky actions need a durable pause.

## Grok Bot

- [`b-nnett/grok-bot-0.18-reconstructed`](https://github.com/b-nnett/grok-bot-0.18-reconstructed) reconstructs a shipped macOS app to study its boundaries.
- Layers: Electron main (settings, secrets, auth, plugin lifecycle, box connectors), a narrow preload RPC bridge, a coordinator, a host, and a renderer. The renderer never owns credentials or execution.
- An inference router selects between Cursor, Claude Code, Codex, and OpenRouter per turn while preserving streaming, thinking, plugins, and MCP tool execution.
- Execution runs in a remote box or an owned local Docker sandbox, with loopback-only ports and a validated lifecycle.
- Architecture lesson for aedot: keep the client thin, keep provider selection behind one interface, and separate "what the agent is" from "where tools run". aedot follows the first two; it uses a confined host workspace instead of a VM.

## Dots / Open Dot

- [`composio-community/open-dot`](https://github.com/composio-community/open-dot) is a local-first desktop app with its own server and SQLite storage.
- A dot has a persistent browser profile, app integrations, a workspace, rules that decide when to ask, routines, triggers, and memory/skills.
- All UI state arrives through one event stream; the window is a view over the server. Closing the window keeps the dots running until the app quits.
- Routines post each run into their own chat and send a notification. Approval rules are checked by a small model and resolved by a card in the chat.
- Architecture lesson for aedot: routines, notifications, and approvals are first-class state, not UI-only features. aedot already had routines/reminders/notifications; the file approval gate is modeled on the same "pause durably, resume after a person answers" idea.

## What aedot adopts

1. **Host owns state.** One Node process owns SQLite through pi-durable; browsers and the CLI are clients.
2. **Long-lived work.** Reminders and routines are durable tasks that sleep without holding a process and resume after a restart.
3. **Provider separation.** pi-ai hides model providers; credentials stay in the local pi config or environment, never in the browser.
4. **Ask before changing.** Overwriting or editing an existing workspace file parks the tool on a durable approval signal until the UI answers.
5. **One identity, small surface.** One agent, one workspace, memory shared across chats, and a deliberately small tool set.
6. **Content-first UI.** Neutral canvas, one accent, no nested cards, and motion only where it explains a state change.

## What aedot does not copy

- Full desktop or phone computer control, a signed-in browser profile, and screen takeover.
- Docker as the only isolation story; aedot exposes one `SandboxProvider` seam instead
  (`microsandbox` microVM on the desktop, `opensandbox` remote container on a VPS).
  The plain `local` runner and the file tools are workspace-confined but are not a
  security boundary.
- Cloud sandboxes, a multi-device relay, voice calls, group chats, or a thousand-app integration catalog.
- The upstream telemetry and update machinery.

## Possible next steps

- A skill document store so repeated procedures can be saved and recalled.
- Subagents for research that run in their own conversations and report back.
- A provider router UI that lists every configured provider, not only the selected one.
- A single unified event stream for conversation views and session documents.
- An encrypted vault for credentials used by tools, kept outside the model context.
