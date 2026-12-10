# Memory

The memory drawer is the owner’s view of the account’s structured memory:
owner-written items are accepted immediately, agent-written items are proposals
unless the auto-accept confidence is configured, and every item carries a kind,
scope, revision, and optional expiry. The inbox shows proposals that need a
decision.

## Sub-features

- `memory-add` adds a typed memory from the drawer; the owner’s write is accepted immediately.
- `memory-propose` stores an agent `remember` call as `pending` (unless `NOVA_MEMORY_AUTO_ACCEPT` accepts it), excluded from recall.
- `memory-decide` accepts or rejects a pending proposal in the drawer or inbox.
- `memory-scope` filters recall by `account`, `group`, `bot`, or `conversation`; the drawer sets `bot`/`group` only when the open chat is bound to one, otherwise it widens to `account`.
- `memory-about` groups account-scope, non-pending, non-expired items under 关于我.
- `memory-edit` edits an item from the 关于我 row; the revision bumps.
- `memory-delete` removes an item from its card.
- `memory-export` downloads the whole store as readable JSON.
- `memory-import` re-imports an export with text-level deduplication, but it is not a lossless round-trip.
- `memory-supersede` expires an old item when a new one replaces it; it is an API/tool path, not a drawer control.

## How to get to it (user POV)

- Click `记忆` in the sidebar nav.
- Pending proposals also appear in the inbox (`#inboxBtn`).
- 关于我 rows expose an inline edit; saved cards expose a delete button.
- The agent uses `remember`, `recall`, `update_memory`, and `forget` in chat.

## Driving it

- `npm test` runs `src/memory/service.test.ts`, `src/memory/scope.test.ts`,
  `src/memory/portable.test.ts`, and `src/memory/vector-index.test.ts`.
- `npm run test:memory-scope` asserts account/group/bot/conversation scoping
  over HTTP, including the widen-to-account behaviour for an unbound chat.
- `npm run test:inbox` covers the proposal inbox (accept/reject/snooze).

## Gotchas

- Owner-added items are accepted immediately. Agent `remember` calls are
  proposals unless `NOVA_MEMORY_AUTO_ACCEPT` is set at or below the item’s
  confidence. `update_memory` mutates an item without a review step.
- `narrowed: true` is an internal `ResolvedWrite` detail, not an HTTP field.
  Assert the returned `item.scope` instead; a bot/group selection without a
  bound chat widens to `account`.
- Import keeps only text/kind/scope/tags/confidence/source; it drops `pending`,
  `validUntil`, `supersedes`, `conversationId`, `botId`, and `groupId`. A
  pending export becomes active on import; a narrow-scope import becomes
  ownerless and invisible to recall.
- Adding an owner memory that duplicates a pending proposal does not clear the
  proposal through the HTTP route (it needs `confirmPending`, which the route
  does not pass). Delete/accept the proposal separately.
- Expired or superseded items are hidden from the API list and from recall; the
  drawer renders them from the raw `nova.memory` SSE so the audit view still
  shows them. API checks should assert `stats.expired`, not item presence.
- Export is a download in the browser; for a deterministic check, call
  `/api/memory/export` from the page and assert `{version: 1, items}`.
