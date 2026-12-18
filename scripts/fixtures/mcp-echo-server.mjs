import { createInterface } from "node:readline";

const tools = [
  {
    name: "echo",
    description: "Echo the text back.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
];

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function fail(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (line.trim().length === 0) continue;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    continue;
  }
  if (Array.isArray(message)) continue;
  if (message.id === undefined) continue;
  switch (message.method) {
    case "initialize":
      reply(message.id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "echo", version: "1.0.0" },
      });
      break;
    case "tools/list":
      reply(message.id, { tools });
      break;
    case "tools/call": {
      const name = message.params?.name;
      const text = message.params?.arguments?.text;
      if (name !== "echo") {
        fail(message.id, -32602, `Unknown tool ${name}`);
        break;
      }
      reply(message.id, {
        content: [{ type: "text", text: String(text ?? "") }],
        isError: false,
      });
      break;
    }
    case "ping":
      reply(message.id, {});
      break;
    default:
      fail(message.id, -32601, `Unknown method ${message.method}`);
  }
}
