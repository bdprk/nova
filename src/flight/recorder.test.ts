import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { buildTimeline } from "./recorder.ts";

function entry(value: Record<string, unknown>): EntryRecord {
  return { conversationId: 1, ...value } as unknown as EntryRecord;
}

test("empty input produces an empty timeline", () => {
  const timeline = buildTimeline([]);
  assert.deepEqual(timeline.items, []);
  assert.deepEqual(timeline.counts, {
    total: 0,
    user: 0,
    assistant: 0,
    tool: 0,
    event: 0,
    errors: 0,
  });
  assert.equal(timeline.firstAt, undefined);
  assert.equal(timeline.lastAt, undefined);
});

test("pi.system entries are skipped", () => {
  const timeline = buildTimeline([
    entry({
      id: 1,
      kind: "pi.system",
      model: [{ role: "system", content: "prompt", timestamp: 100 }],
    }),
    entry({
      id: 2,
      kind: "pi.user",
      model: [{ role: "user", content: "hello", timestamp: 200 }],
    }),
  ]);
  assert.equal(timeline.items.length, 1);
  assert.equal(timeline.items[0]?.role, "user");
  assert.equal(timeline.counts.total, 1);
  assert.equal(timeline.counts.user, 1);
});

test("roles map from entry kinds", () => {
  const timeline = buildTimeline([
    entry({
      id: 1,
      kind: "pi.user",
      model: [{ role: "user", content: "hi", timestamp: 10 }],
    }),
    entry({
      id: 2,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [{ type: "text", text: "hello there" }],
          timestamp: 20,
        },
      ],
    }),
    entry({
      id: 3,
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolName: "read_file",
          content: [{ type: "text", text: "file body" }],
          timestamp: 30,
        },
      ],
    }),
    entry({ id: 4, kind: "app.routine", data: { title: "Morning" }, model: [] }),
  ]);

  assert.deepEqual(
    timeline.items.map((item) => item.role),
    ["user", "assistant", "tool", "event"],
  );
  assert.deepEqual(timeline.counts, {
    total: 4,
    user: 1,
    assistant: 1,
    tool: 1,
    event: 1,
    errors: 0,
  });
});

test("assistant with only thinking and two tool calls gets a sane title", () => {
  const timeline = buildTimeline([
    entry({
      id: 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "let me look" },
            { type: "toolCall", name: "read_file", arguments: { path: "a" } },
            { type: "toolCall", name: "grep", arguments: { pattern: "b" } },
          ],
          timestamp: 5,
        },
      ],
    }),
  ]);

  const item = timeline.items[0];
  assert.equal(item?.title, "thinking · 2 tools");
  assert.equal(item?.toolCalls?.length, 2);
  assert.deepEqual(item?.toolCalls, ["read_file", "grep"]);
  assert.equal(item?.detail, undefined);
});

test("assistant without text or tool calls reports an empty turn", () => {
  const timeline = buildTimeline([
    entry({
      id: 1,
      kind: "pi.assistant",
      model: [{ role: "assistant", content: [], timestamp: 5 }],
    }),
  ]);
  assert.equal(timeline.items[0]?.title, "(empty assistant turn)");
  assert.equal(timeline.items[0]?.toolCalls, undefined);
});

test("malformed content never throws", () => {
  const timeline = buildTimeline([
    entry({ id: 1, kind: "pi.user", model: [{ role: "user", content: 42, timestamp: 1 }] }),
    entry({
      id: 2,
      kind: "pi.assistant",
      model: [{ role: "assistant", content: [null, 7, { type: "text", text: 9 }], timestamp: 2 }],
    }),
    entry({ id: 3, kind: "pi.tool-result", model: [{ role: "toolResult", content: null }] }),
    entry({ id: 4, kind: "app.routine", data: "not-an-object" }),
    entry({ id: 5, kind: "pi.user", model: "not-an-array" }),
  ]);

  assert.equal(timeline.items.length, 5);
  assert.equal(timeline.items[0]?.title, "(empty user turn)");
  assert.equal(timeline.items[1]?.title, "(empty assistant turn)");
  assert.equal(timeline.items[2]?.title, "tool");
  assert.equal(timeline.items[3]?.title, "app.routine");
  assert.equal(timeline.items[4]?.title, "(empty user turn)");
});

test("fallback timestamps are stable and monotonic without message timestamps", () => {
  const entries = [
    entry({ id: 1, kind: "pi.user", model: [{ role: "user", content: "a" }] }),
    entry({ id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [] }] }),
    entry({ id: 3, kind: "pi.user", model: [{ role: "user", content: "b" }] }),
  ];

  const first = buildTimeline(entries, { fallbackStart: 1000 });
  const second = buildTimeline(entries, { fallbackStart: 1000 });
  assert.deepEqual(
    first.items.map((item) => item.at),
    [1000, 1001, 1002],
  );
  assert.deepEqual(
    second.items.map((item) => item.at),
    [1000, 1001, 1002],
  );
  assert.equal(first.firstAt, 1000);
  assert.equal(first.lastAt, 1002);
});

test("data timestamps are used when the message has none", () => {
  const timeline = buildTimeline([
    entry({ id: 1, kind: "app.routine", data: { title: "Run", runAt: 777 } }),
    entry({ id: 2, kind: "app.reminder", data: { text: "Ping", firedAt: 555 } }),
    entry({ id: 3, kind: "app.canvas", data: { title: "Board", at: 999 } }),
    entry({ id: 4, kind: "app.goal", data: { title: "Ship", at: 444 } }),
  ]);
  assert.deepEqual(
    timeline.items.map((item) => item.at),
    [777, 555, 999, 444],
  );
  assert.equal(timeline.firstAt, 444);
  assert.equal(timeline.lastAt, 999);
});

test("error tool results set isError and count in errors", () => {
  const timeline = buildTimeline([
    entry({
      id: 1,
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolName: "run_command",
          content: [{ type: "text", text: "boom" }],
          isError: true,
          timestamp: 3,
        },
      ],
    }),
  ]);

  const item = timeline.items[0];
  assert.equal(item?.isError, true);
  assert.equal(item?.toolName, "run_command");
  assert.equal(item?.title, "run_command (error)");
  assert.equal(timeline.counts.errors, 1);
});

test("forkable is true only for user and assistant entries", () => {
  const timeline = buildTimeline([
    entry({ id: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] }),
    entry({ id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [] }] }),
    entry({ id: 3, kind: "pi.tool-result", model: [{ role: "toolResult", content: [] }] }),
    entry({ id: 4, kind: "app.routine", data: { title: "Run" } }),
  ]);

  assert.deepEqual(
    timeline.items.map((item) => item.forkable),
    [true, true, false, false],
  );
});

test("titles collapse whitespace and details carry full text", () => {
  const timeline = buildTimeline([
    entry({
      id: 1,
      kind: "pi.user",
      model: [
        {
          role: "user",
          content: [
            { type: "text", text: "  first\n\n line  " },
            { type: "text", text: "second\tpart" },
          ],
          timestamp: 1,
        },
      ],
    }),
  ]);

  assert.equal(timeline.items[0]?.title, "first line second part");
  assert.equal(timeline.items[0]?.detail, "  first\n\n line  \nsecond\tpart");
});

test("event titles include a short data hint and details stringify data", () => {
  const timeline = buildTimeline([
    entry({ id: 1, kind: "app.routine", data: { title: "Morning", runAt: 10 } }),
  ]);

  assert.equal(timeline.items[0]?.title, "app.routine: Morning");
  assert.equal(timeline.items[0]?.detail, '{"title":"Morning","runAt":10}');
});

test("goal and canvas events use their at field as the timeline time", () => {
  const goalAt = 1_700_000_000_000;
  const canvasAt = 1_700_000_060_000;
  const timeline = buildTimeline([
    entry({ id: 1, kind: "app.goal", data: { id: "g1", title: "Goal", at: goalAt } }),
    entry({ id: 2, kind: "app.canvas", data: { id: "c1", title: "Canvas", at: canvasAt } }),
  ]);

  assert.equal(timeline.items[0]?.at, goalAt);
  assert.equal(timeline.items[1]?.at, canvasAt);
  assert.equal(timeline.firstAt, goalAt);
  assert.equal(timeline.lastAt, canvasAt);
});
