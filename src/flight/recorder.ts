import type { EntryRecord } from "@earendil-works/pi-durable";

export type TimelineRole = "user" | "assistant" | "tool" | "system" | "event";

export type TimelineItem = {
  entryId: number;
  kind: string;
  role: TimelineRole;
  at: number;
  title: string;
  detail?: string;
  toolName?: string;
  isError?: boolean;
  byTaskId?: string;
  head?: number;
  forkable: boolean;
  toolCalls?: readonly string[];
};

export type TimelineCounts = {
  total: number;
  user: number;
  assistant: number;
  tool: number;
  event: number;
  errors: number;
};

export type Timeline = {
  items: TimelineItem[];
  counts: TimelineCounts;
  firstAt: number | undefined;
  lastAt: number | undefined;
};

type UnknownRecord = Record<string, unknown>;

const TITLE_LIMIT = 120;
const DETAIL_LIMIT = 2000;

function asRecord(value: unknown): UnknownRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as UnknownRecord;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value;
}

function titleText(value: string): string {
  return truncate(collapse(value), TITLE_LIMIT).trimEnd();
}

function firstMessage(entry: UnknownRecord): UnknownRecord | undefined {
  const model = entry.model;
  if (!Array.isArray(model) || model.length === 0) {
    return undefined;
  }
  return asRecord(model[0]);
}

function textBlocks(content: unknown): string[] {
  if (typeof content === "string") {
    return content.length > 0 ? [content] : [];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  const texts: string[] = [];
  for (const value of content) {
    const block = asRecord(value);
    if (block?.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts;
}

function thinkingBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const texts: string[] = [];
  for (const value of content) {
    const block = asRecord(value);
    if (block?.type === "thinking" && typeof block.thinking === "string") {
      texts.push(block.thinking);
    }
  }
  return texts;
}

function toolCallNames(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const names: string[] = [];
  for (const value of content) {
    const block = asRecord(value);
    if (block?.type === "toolCall" && typeof block.name === "string") {
      names.push(block.name);
    }
  }
  return names;
}

function detailText(parts: readonly string[]): string | undefined {
  const value = parts.join("\n");
  if (value.trim().length === 0) {
    return undefined;
  }
  return truncate(value, DETAIL_LIMIT);
}

function roleOf(kind: string): TimelineRole {
  switch (kind) {
    case "pi.user":
      return "user";
    case "pi.assistant":
      return "assistant";
    case "pi.tool-result":
      return "tool";
    default:
      return "event";
  }
}

function eventHint(data: UnknownRecord | undefined): string | undefined {
  if (!data) {
    return undefined;
  }
  for (const key of ["title", "text", "message", "prompt", "name"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return collapse(value);
    }
  }
  return undefined;
}

function stringifyData(data: unknown): string | undefined {
  if (data === undefined) {
    return undefined;
  }
  try {
    const value = JSON.stringify(data);
    return typeof value === "string" && value.length > 0 ? truncate(value, DETAIL_LIMIT) : undefined;
  } catch {
    return undefined;
  }
}

function timestampOf(
  message: UnknownRecord | undefined,
  data: UnknownRecord | undefined,
  fallbackStart: number,
  index: number,
): number {
  const fromMessage = finiteNumber(message?.timestamp);
  if (fromMessage !== undefined) {
    return fromMessage;
  }
  for (const key of ["firedAt", "createdAt", "runAt", "at"]) {
    const fromData = finiteNumber(data?.[key]);
    if (fromData !== undefined) {
      return fromData;
    }
  }
  return fallbackStart + index;
}

function emptyTimeline(): Timeline {
  return {
    items: [],
    counts: { total: 0, user: 0, assistant: 0, tool: 0, event: 0, errors: 0 },
    firstAt: undefined,
    lastAt: undefined,
  };
}

export function buildTimeline(
  entries: readonly EntryRecord[],
  options?: { fallbackStart?: number },
): Timeline {
  if (!Array.isArray(entries) || entries.length === 0) {
    return emptyTimeline();
  }

  const fallbackStart = finiteNumber(options?.fallbackStart) ?? 0;
  const items: TimelineItem[] = [];

  for (const value of entries) {
    const entry = asRecord(value);
    if (!entry) {
      continue;
    }

    const kind = typeof entry.kind === "string" ? entry.kind : "unknown";
    if (kind === "pi.system") {
      continue;
    }

    const role = roleOf(kind);
    const message = firstMessage(entry);
    const data = asRecord(entry.data);
    const content = message?.content;
    const index = items.length;

    let title = kind;
    let detail: string | undefined;
    let toolName: string | undefined;
    let isError: boolean | undefined;
    let toolCalls: string[] | undefined;

    if (role === "user") {
      const texts = textBlocks(content);
      const collapsed = collapse(texts.join(" "));
      title = collapsed.length > 0 ? titleText(collapsed) : "(empty user turn)";
      detail = detailText(texts);
    } else if (role === "assistant") {
      const texts = textBlocks(content);
      const thinking = thinkingBlocks(content);
      toolCalls = toolCallNames(content);

      const firstText = texts.map(collapse).find((text) => text.length > 0);
      if (firstText !== undefined) {
        title = titleText(firstText);
      } else if (toolCalls.length > 0) {
        const noun = toolCalls.length === 1 ? "tool" : "tools";
        title = `thinking · ${toolCalls.length} ${noun}`;
      } else if (thinking.some((text) => collapse(text).length > 0)) {
        title = "thinking";
      } else {
        title = "(empty assistant turn)";
      }

      detail = detailText(texts);
      if (toolCalls.length === 0) {
        toolCalls = undefined;
      }
    } else if (role === "tool") {
      toolName = typeof message?.toolName === "string" && message.toolName.length > 0
        ? message.toolName
        : "tool";
      isError = message?.isError === true ? true : undefined;
      title = titleText(`${toolName}${isError ? " (error)" : ""}`);
      detail = detailText(textBlocks(content));
    } else {
      const hint = eventHint(data);
      title = titleText(hint ? `${kind}: ${hint}` : kind);
      detail = stringifyData(entry.data);
    }

    const item: TimelineItem = {
      entryId: finiteNumber(entry.id) ?? 0,
      kind,
      role,
      at: timestampOf(message, data, fallbackStart, index),
      title,
      forkable: role === "user" || role === "assistant",
    };

    if (detail !== undefined) {
      item.detail = detail;
    }
    if (toolName !== undefined) {
      item.toolName = toolName;
    }
    if (isError !== undefined) {
      item.isError = isError;
    }
    const byTaskId = finiteNumber(entry.byTaskId);
    if (byTaskId !== undefined) {
      item.byTaskId = String(byTaskId);
    }
    const head = finiteNumber(entry.head);
    if (head !== undefined) {
      item.head = head;
    }
    if (toolCalls !== undefined) {
      item.toolCalls = toolCalls;
    }

    items.push(item);
  }

  if (items.length === 0) {
    return emptyTimeline();
  }

  const counts: TimelineCounts = {
    total: items.length,
    user: 0,
    assistant: 0,
    tool: 0,
    event: 0,
    errors: 0,
  };

  let firstAt: number | undefined;
  let lastAt: number | undefined;

  for (const item of items) {
    switch (item.role) {
      case "user":
        counts.user += 1;
        break;
      case "assistant":
        counts.assistant += 1;
        break;
      case "tool":
        counts.tool += 1;
        break;
      case "event":
        counts.event += 1;
        break;
      case "system":
        break;
    }
    if (item.isError === true) {
      counts.errors += 1;
    }
    firstAt = firstAt === undefined ? item.at : Math.min(firstAt, item.at);
    lastAt = lastAt === undefined ? item.at : Math.max(lastAt, item.at);
  }

  return { items, counts, firstAt, lastAt };
}
