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

## Driving it with the CDP harness

Preconditions:

- `run --feature=memory` has registered the `verify` account.
- The memory drawer is closed and the store is empty.

- **Open.** Click `[data-drawer="memory"]`. Wait for `#memoryText`.
- **Add.** Set `#memoryText` to
  `Verify memory: proof is kept in the artifacts directory.`, set
  `#memoryKind` to `fact`, leave `#memoryScope` at `account`, click
  `#addMemory`. Wait for `#memoryList .memory-card .memory-text` to contain
  `Verify memory`.
- **Confirm.** Fetch `/api/memory` from the page and require an item whose text
  contains `Verify memory`, `scope === "account"`, and `pending !== true`. The
  helper records `apiListed`.
- **Scope.** Leave the drawer at `account` for this proof. The drawer sends
  `conversationId` for `conversation` and the active conversation’s `botId` or
  `groupId` for `bot`/`group`; an unbound chat has neither, so the server widens
  to `account`. A narrow scope can also be set through `POST /api/memory` with
  the explicit owner fields.
- **About edit.** In `#memoryAbout`, click `[data-about-edit]` on the
  `Verify memory` row, set the `.about-input` value, press Enter, and wait for
  the row to re-render with the new text and a higher revision.
- **Delete.** Click `[data-delete-memory]` on the card; the card disappears and
  `/api/memory` no longer lists it.
- **Proposal (separate).** Use a provider that calls `remember`, or
  `npm run test:live:tools` with `NOVA_LIVE_*` set. The item lands in `pending`,
  the inbox shows it, and `保留` moves it into recall. The helper’s memory
  feature does not exercise this path.

## Gotchas

- A fresh instance without a provider returns `503`; memory operations go
  through the account host like every other route.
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
