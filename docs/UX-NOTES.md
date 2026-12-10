# UX notes: what nova borrows, and from where

This is a short record of the open-source projects read while shaping nova's
product surface, what was taken, and what was deliberately left out. It exists so
a later change can be judged against a reason rather than a taste.

Sources read locally: OpenDot (`D:/用户/trevv/桌面/OpenDot-main-b08425d/OpenDot`,
especially `DESIGN.md` and `docs/personal-agent/{bot-groups,bot-handoffs,group-discussion,goal-teams}.md`)
and the Rakazo source map + screenshots under `docs/rakazo-port/`.

## Borrowed

| Pattern | Source | Why it fits nova |
| --- | --- | --- |
| Conversation-first layout: left rail of identities, one chat canvas, context on demand | Grok Bot via OpenDot `DESIGN.md` | The product is a chat with assistants; a dashboard would demote the thing people came for |
| Approval as one of the few explicit surfaces, with target, scope and "allow once" | Grok Bot via OpenDot `DESIGN.md` §12.4 | An approval is the moment the user must actually decide; it earns the interruption |
| Flat rows, no card-in-card, muted timestamps | OpenDot design tokens | Reads as one transcript, not a feed of widgets |
| Group chat with leading `@name` routing and a persistent speaker | Rakazo README + screenshots; OpenDot `bot-groups.md` | Already in nova; the screenshot confirmed the interaction reads well |
| A pending state before something becomes trusted | Rakazo's bot-first model; nova's own Skill Forge | Same principle applied to memory: propose, then enable |
| Inbox as a projection over committed state | nova's own Flight Recorder reasoning | No second writer, so the inbox cannot drift from the store it summarizes |

## Rejected for now

| Pattern | Why not yet |
| --- | --- |
| Group discussion with a model coordinator, turn budgets and relay protocol (OpenDot `group-discussion.md`) | Needs a durable group run and an approval surface first; it is P5 scope, not P1 |
| Handoff grant intersection with tool/path/host lists (OpenDot `bot-handoffs.md`) | The precondition is proven (`docs/adr/001-handoff-target.md`); the grant model lands with P4 |
| Full bot computer with live screen takeover (Rakazo) | Heavy provider matrix; nova starts with a sandboxed command runner and adds a browser later |
| Pages / shareable artifacts (Rakazo) | Real, but after the assistant is trustworthy enough to produce them |
| Thousands of integrations (Rakazo via Composio/Pipedream) | MCP plus an OpenAPI import is the first step; a catalog is a business, not a feature |

## Mira (desktop, read from the installed app)

Mira is not a personal agent, but its member surface is the closest reference
for multi-bot. What was borrowed:

| Pattern | What nova took |
| --- | --- |
| 28 silhouette faces with eyes, each with its own colour; a name hash assigns one when none is chosen | The `NovaFaces` set and `faceIdForName`; the same renderer draws rail, chat, groups and cards |
| The creator is one screen: big preview, name, "what it does", the face grid, then model and scope | The bot editor's hero + face grid; nova keeps its existing four-part prompt instead of Mira's scope selector |
| A coordinator described as "hands work to the right assistant and tracks it", with "one task goes to one assistant" | The `ask_bot` contract, the host-mode group prompt, and the audit row |
| Delegation is a task state machine (wait/running/results), not free chat | Handoff statuses and cards; models cannot dispatch each other with plain text |

Rejected: copying Mira's assistant market, invitations and credit-source picker.
They serve a team-chat product, not a single-owner durable agent, and they would
add distribution surface before the delegation core is stable.

## AutoGen GroupChat and teams (read)

AutoGen is the mature reference for multi-agent speaking, so it is worth stating
what nova deliberately does not copy:

| AutoGen pattern | Why nova does not take it |
| --- | --- |
| Round-robin speaker rotation over every member | Each member answers every turn whether or not it has the task; cost grows with roster size |
| A completion model that selects the next speaker | A router model per turn adds spend and latency, and its choice is unauditable |
| Termination by a marker word in model text | The model writes its own stopping condition; a missed marker loops, a planted one stops early |
| Free manager/participant chat with history shared verbatim | Every member's transcript grows with every other member's, and no single owner holds the approval |
| No explicit turn cap (steering only by termination) | A stuck team has no wall-clock or token boundary |

What was taken:

| Pattern | What nova took |
| --- | --- |
| Teams are stateful and resume from where they stopped | Bot sessions and handoff rows in SQLite; a restart resumes the account, not a scratch run |
| A turn can be stopped externally, gracefully or immediately | `abort` stops the caller and every deeper hop; a budget stops a turn that outlives its wall clock |
| A delegation message can carry a structured handoff with rules | `ask_bot` with a grant, depth cap and fan-out cap — the host dispatches, members never cold-call each other |
| Start with one agent; teams need scaffolding to steer | The group host prompt names at most three subtasks and the default speaker keeps the floor |

The narrow P4b, if it happens, is therefore not AutoGen's GroupChat: it is the
host decomposing one request into at most three `ask_bot` calls under a turn
budget, with no model-to-model text routing.

## Grok Bot alternatives and Goose (read 2026-12-09)

Grok Bot itself is closed. Two open-source takes on it were read for product
shape — [`gawkbot`](https://github.com/najmuzzaman-mohammad/gawkbot) and
[`RokBot`](https://github.com/hongfaqiu/rokbot) — plus
[`Goose`](https://github.com/block/goose) for the extension seam. No code was
taken.

| Source | Product shape | What nova took | What it left out |
| --- | --- | --- | --- |
| gawkbot | A bot per workflow builds a real screen (a microapp), a schedule, tools and its own data; every external write waits for a tap | The microapp as the unit the agent leaves behind, and the rule that building is not the same as publishing | Per-bot cloud desktops, adopting other agent CLIs, the notch/iPhone surface, a 1,200-integration catalog |
| RokBot | A self-hosted Grok Bot alternative: local canvas pages, six clients, per-bot computers, voice and image generation | The canvas card in chat and the local-first idea that the page lives beside the agent | Public share links (deferred until revocation is designed), voice calls, image generation, input suggestions, VNC desktops and the client matrix |
| Goose | A local agent backend with MCP and an ACP interface | Confirmation that MCP is the extension seam and the CLI/server split is the right shape | Recipes and custom branded distributions; nova's skills and bot profiles already cover the saved-procedure need |

The first one built was the canvas, because it needs no provider key, no new
service and no public route: it is a file in the workspace plus a sandboxed
view. Voice and image generation each need a provider matrix; public sharing
needs a token, revocation and a rate-limited unauthenticated route; a bot
computer is a different security boundary. All of those are worth doing only
after this one is boring.

## Grok Bot 0.18 renderer (read 2026-12-10)

The open-source reconstruction [`b-nnett/grok-bot-0.18-reconstructed`](https://github.com/b-nnett/grok-bot-0.18-reconstructed)
was read for its shipped renderer CSS and theme tokens. It is a dark,
low-chrome Electron UI: a 52px custom title bar, a `#f7f7f7` light sidebar (or
`#111111` dark), a `#fcfcfc` editor surface, a 690px transcript column with 28px
top padding, a 51px chat header, 34px agent avatars, 58px agent rows, and 18px
message bubbles with 8px × 12px padding. The single accent is `#1084fe`; text is
`#141414` with secondary/meta text at 60% and 40% alpha.

What nova took: the robot app mark, the narrower 690px conversation column, the
56px chat header, the single `#1084fe` accent, and the custom title bar. In the
MyGo desktop the hidden system strip carries one page-drawn 44px row: the robot
mark at the left and custom minimize/maximize/close at the right, with
`HideWindowButtons` removing the native pair (clicking the three controls was
verified in the live webview). The window also fits itself to the display's
work area, because the old 1280×820 default was wider than a 125% laptop and put
the left rail and the close buttons off screen. At short heights the rail trims
its spacing and shows exactly two bot rows instead of shrinking row heights or
letting a third peek through the scroll edge. What it did not take: the
dark-only theme (nova keeps the local light design contract), Electron, the
computer shell, or the plugin marketplace.

## Rules kept from the read

- One accent colour, used only for current identity, primary action, focus and
  working state. No per-feature colours.
- Motion only where it explains a state change; `prefers-reduced-motion` wins.
- A count is a badge, not a dashboard; a queue is a list, not a grid of cards.
- Never show "done" for work a model merely claimed: goals, approvals and usage
  all read committed state.