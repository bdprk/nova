import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const server = process.env.AEDOT_SERVER ?? `http://${config.host}:${config.port}`;
const token = process.env.AEDOT_TOKEN ?? config.token;

type Conversation = { id: string; title: string; archived: boolean };

function url(path: string): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${server}${path}${token ? `${separator}token=${encodeURIComponent(token)}` : ""}`;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url(path), { ...init, headers });
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { error: text };
  }
  if (!response.ok) {
    throw new Error((payload as { error?: string })?.error ?? `HTTP ${response.status}`);
  }
  return payload as T;
}

async function pickConversation(forceNew: boolean): Promise<Conversation> {
  const data = await call<{ conversations: Conversation[] }>("/api/bootstrap");
  const wanted = process.env.AEDOT_CONVERSATION;
  if (!forceNew) {
    const found = data.conversations.find((conversation) => !conversation.archived && conversation.id === wanted)
      ?? data.conversations.find((conversation) => !conversation.archived);
    if (found) return found;
  }
  const created = await call<{ conversation: Conversation }>("/api/conversations", {
    method: "POST",
    body: JSON.stringify({}),
  });
  return created.conversation;
}

async function ask(conversation: Conversation, text: string): Promise<void> {
  stdout.write("aedot › ");
  try {
    const result = await call<{
      status: string;
      answer?: string;
      reason?: string;
      detail?: string;
    }>(`/api/conversations/${encodeURIComponent(conversation.id)}/ask`, {
      method: "POST",
      body: JSON.stringify({ text }),
    });
    if (result.status === "done") {
      stdout.write(`${result.answer ?? ""}\n\n`);
    } else {
      stdout.write(`(没有完成: ${result.reason ?? "unknown"}${result.detail ? ` — ${result.detail}` : ""})\n\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    stdout.write(`(请求失败: ${error instanceof Error ? error.message : String(error)})\n\n`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const forceNew = args.includes("--new");
  const text = args.filter((arg) => arg !== "--new").join(" ").trim();
  const conversation = await pickConversation(forceNew);

  if (text.length > 0) {
    await ask(conversation, text);
    return;
  }

  stdout.write(`aedot · ${server} · 对话 #${conversation.id} ${conversation.title}\n`);
  stdout.write("命令: /new 新对话  /stop 停止  /compact 压缩上下文  /status 状态  /exit 退出\n\n");
  const readline = createInterface({ input: stdin, output: stdout });
  let current = conversation;
  try {
    while (true) {
      const line = (await readline.question("you › ")).trim();
      if (line.length === 0) continue;
      if (line === "/exit" || line === "/quit") break;
      if (line === "/new") {
        current = await pickConversation(true);
        stdout.write(`新对话 #${current.id}\n\n`);
        continue;
      }
      if (line === "/stop") {
        await call(`/api/conversations/${encodeURIComponent(current.id)}/abort`, { method: "POST" });
        stdout.write("已停止\n\n");
        continue;
      }
      if (line === "/compact") {
        const result = await call<{ taskId: string }>(`/api/conversations/${encodeURIComponent(current.id)}/compact`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        stdout.write(`压缩任务 ${result.taskId}\n\n`);
        continue;
      }
      if (line === "/status") {
        const health = await call<Record<string, string>>("/api/health");
        stdout.write(`${JSON.stringify(health, null, 2)}\n\n`);
        continue;
      }
      await ask(current, line);
    }
  } finally {
    readline.close();
  }
}

main().catch((error) => {
  console.error(`aedot: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});