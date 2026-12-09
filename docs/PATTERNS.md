# Product patterns behind nova

These are the product patterns nova was designed around, stated as requirements
rather than as citations. Each one is a rule the implementation can be checked
against.

## A personal agent is a long-lived host, not a chat window

An assistant that only answers inside an open window cannot do anything while
the window is closed. The agent therefore owns state and scheduled work
independently of the UI: reminders and routines are durable tasks that sleep
without holding a process, and they resume after a restart. The client is a
view; closing it changes nothing about what the agent is doing.

Consequence for nova: `AgentHost` starts with the server, not with a browser
session, and every scheduled run is committed before it executes.

## Act, but pause before anything irreversible

Deleting a file, overwriting existing content, sending a message on the user's
behalf and running a command are all actions with consequences outside the
conversation. The agent may prepare them, but the commit happens only after a
person answers.

Consequence for nova: the policy engine decides allow / ask / deny before a tool
runs, and an `ask` verdict parks the tool call on a durable signal. The approval
survives a restart, because it is stored, not held in memory.

## The client never owns credentials or execution

A renderer that holds API keys or spawns processes is one XSS away from losing
everything. Model credentials stay in the local config or the environment,
tools execute on the host or in a sandbox, and the client only sees text and
state.

Consequence for nova: keys are masked at the API edge and never written to the
event log; the desktop shell is a WebView2 window with no privileged bridge
beyond "restart the backend".

## Memory is state, not a side effect

If the agent remembers something, that fact should be inspectable, revisable,
exportable and forgettable. Memory items therefore carry a kind, a scope,
confidence, a revision and a provenance trail; a correction supersedes the old
item instead of deleting history.

Consequence for nova: memory lives in a durable document committed with the
conversation, and the API exposes list / edit / forget rather than only an
implicit extraction step.

## Routines post where the user will see them

A scheduled task that writes into a log nobody reads is not a feature. Each run
lands in its own conversation and raises a notification, so the result has a
home and the user can reply to it.

Consequence for nova: routines carry a target conversation, and each run writes
a transcript entry there before posting to a channel.

## One identity, small surface

One agent with a name and a persona, one workspace, memory shared across chats,
and a deliberately small tool set. A large catalog of integrations is not the
same as a capable assistant, and every added tool is an added failure mode.

Consequence for nova: the tool surface is memory, files, web fetch, skills, MCP,
goals, reminders, routines, sandboxed commands and canvases. Anything else is an
MCP server the user opts into.

## Content-first UI

A neutral canvas, one accent colour, no nested cards, and motion only where it
explains a state change. The interface should make the conversation the largest
object on screen.

Consequence for nova: three static files, one SSE stream, the drawers, and no
component framework.

## What nova deliberately does not do

- Full desktop or phone screen control, a signed-in browser profile, or screen
  takeover.
- A multi-device relay, voice calls, group chat handoffs, or a thousand-app
  integration catalog.
- Cloud-hosted state as the default; the SQLite file is the product.
- Docker as the only execution boundary.
- Upstream telemetry or an auto-update channel.

## Next steps worth taking

- A skill document store so repeated procedures can be saved and recalled.
- Subagents for research that run in their own conversations and report back.
- A provider router UI that lists every configured provider, not only the
  selected one.
- An encrypted vault for credentials used by tools, kept outside the model
  context.
