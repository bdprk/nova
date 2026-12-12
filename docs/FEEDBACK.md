# Message feedback and the export sink

A vote is an owner decision on one committed assistant message. It is stored on
the account shard in the `nova.feedback` session document, not in the immutable
entry that produced it.

## Local record

| Field | Meaning |
| --- | --- |
| `conversationId`, `entryId` | The exact message the vote applies to. The target must exist and be a `pi.assistant` entry. |
| `value` | `helpful` or `not_helpful`. |
| `requestId` | Idempotency key. The same id with the same value returns the original row; the same id with another value is `409`. |
| `version` | Starts at 1 and increments on a changed value. An update sends the version it read; a stale version is `409`. |
| `generationTaskId` | The entry's `byTaskId`, when pi-durable recorded one. |
| `traceId` | A stable 32-hex identity derived from the account shard, conversation and generation task (or entry, when there is no task). It contains no text. |
| `export` | `disabled`, `pending`, `sent` or `failed`, with attempts, time and a short error. |

One row exists per assistant message. The row keeps its history through the
version counter; the previous vote is not retained as a second row.

## HTTP surface

```text
GET  /api/conversations/:id/feedback
PUT  /api/conversations/:id/messages/:entryId/feedback
GET  /api/feedback
GET  /api/feedback/export
POST /api/feedback/retry
```

The `PUT` body is `{ "value": "helpful" | "not_helpful", "requestId": "...",
"expectedVersion": 0 }`. `requestId` is optional and generated when omitted.
The response is `{ "feedback": FeedbackItem }`. The account-wide endpoints are
for review and backup; the conversation endpoint is what the transcript uses.

## Export contract

Set `NOVA_FEEDBACK_EXPORT_URL` to enable delivery. The sink receives one POST per
vote version:

```json
{
  "schema": "nova.feedback.v1",
  "id": "f0d0...",
  "traceId": "8a3c...",
  "conversationId": "12",
  "entryId": 48,
  "generationTaskId": "37",
  "value": "not_helpful",
  "score": 0,
  "version": 2,
  "createdAt": 1760000000000,
  "updatedAt": 1760000000500
}
```

`generationTaskId` is omitted when the runtime did not attribute the entry to a
task. The request carries `idempotency-key: <id>:<version>` and, when
`NOVA_FEEDBACK_EXPORT_TOKEN` is set, `authorization: Bearer <token>`.

Prompts, answers, tool arguments, file paths, the owner's name and channel
content never enter the payload. The sink sees identifiers and a 0/1 score; an
adapter that maps `traceId` and `score` into a tracing product can be built on
the receiving side without changing nova.

Delivery is best-effort and bounded: at most 256 queued rows, one request in
flight, two attempts for network errors and 5xx, no retry for 4xx. A failed row
stays in the document as `failed` with its attempt count and error.
`POST /api/feedback/retry` re-queues `pending` and `failed` rows. Rows that were
`pending` at shutdown are re-queued on the next open.

Plain HTTP is accepted only for a loopback test sink. A non-loopback sink must be
HTTPS and must not carry credentials, a query or a fragment in the URL.