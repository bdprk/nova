# Performance & latency

The web client's "thinking" time is mostly the model provider; nova can only
remove the parts it owns. This note records those parts so a later change does
not silently make replies slower.

## What dominates

1. **Provider queue / model time.** Measured on the local Magpie gateway with
   `group/ds`, first token is 0.6–3 s for a small prompt and varies more than
   the prompt-size difference. Choosing another model is the only direct lever.
2. **Prompt prefill.** nova's first request is ~11 k tokens (tool schemas plus
   the system prompt). Two things keep that repeatable:
   - `thinkingLevel` is clamped **down** to a level the model supports
     (`effectiveThinkingLevel` in `src/models.ts`). pi-ai otherwise turns an
     unsupported `medium` into `high` on models such as `group/ds`.
   - The wall-clock section is the **last** extension (`nova-clock` in
     `src/extensions/persona.ts`) and has day precision (`YYYY-MM-DD`). Anything that
     changes every second before it would invalidate the cacheable prompt
     prefix. Keep new dynamic sections at the tail.
3. **Time to first visible feedback.** The web client now shows the user's
   bubble and a thinking row immediately, then streams the model's reasoning
   tail plus an elapsed timer. The model text follows as soon as it arrives.
4. **Transfer.** Static shell files are gzip + ETag/304; JSON responses of
   1 KB or more are gzip; SSE has `setNoDelay(true)`, `flushHeaders()`, and
   `partialIntervalMs: 40`.

### Model choice is the largest remaining lever

With the same full nova prompt on the local Magpie gateway, first-token time
was roughly:

| Model | TTFT |
| --- | --- |
| `deepseek/deepseek-flash` | ~0.28 s |
| `group/free` | ~1.3 s |
| `group/ds` | ~1.4 s |

This varies by gateway queue, not only by prompt size. Pick the model in the
composer's model menu (or set Magpie's default); nova follows that selection.

## Tunables

| Setting | Default | Where |
| --- | --- | --- |
| Thinking level | `low` | `NOVA_THINKING`, `nova.config.json`, `thinkingLevel` |
| Partial stream interval | `40ms` | `Harness.open` settings in `src/host.ts` |
| Tool-output interval | `80ms` | same |
| Codemode inline tool budget | `200` tokens | `createCodemodeExtension` |
| Context budget (large-window models) | summarize at ~20k, keep ~8k | `Harness.open` compaction overrides |
| Static/JSON gzip | on | `src/server.ts`, `src/http.ts` |

`GET /api/health` and `/api/bootstrap` report the **effective** thinking level
after model support is taken into account. The web menu only offers the levels
the selected model accepts.

## Checks

```bash
npx tsc --noEmit
npm test
node scripts/test-ui.mjs          # no uncaught page errors
```

For a real provider round trip:

```bash
NOVA_LIVE_BASE_URL=... NOVA_LIVE_MODEL=... node scripts/test-live-model.mjs
```

Prompt-cache regression is covered by `src/host-thinking.test.ts` (stored
`medium` migrates to `low`, and the system+tools prefix stays byte-identical
across turns); the clock format and tail isolation are covered by
`src/extensions/persona.test.ts`.
