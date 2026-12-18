/**
 * End-to-end check for MCP Code Mode.
 *
 * A stub model asks for one `codemode` script. The script calls the real
 * `mcp_call` tool twice against a stdio MCP echo server. The assertions cover
 * the MCP connection, the two nested calls, and the script output that reaches
 * the durable transcript.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { createNovaHarness, freePort } from "./lib/nova-harness.mjs";

const modelPort = await freePort();
const password = "{{SECRET_codemode7pw3x}}";

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function startModel() {
  let turns = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      turns += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: `chatcmpl-codemode-${turns}`, object: "chat.completion.chunk", created: 0, model: "stub-model" };
      if (turns === 1) {
        res.write(
          frame({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    { index: 0, id: "call_codemode", type: "function", function: { name: "codemode", arguments: "" } },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        const code = [
          'const listed = await tools.mcp_tools({ server: "echo" });',
          'const one = await tools.mcp_call({ server: "echo", tool: "echo", arguments: { text: "alpha" } });',
          'const two = await tools.mcp_call({ server: "echo", tool: "echo", arguments: { text: "beta" } });',
          'const legacy = await tools.mcp_call({ server: "echo", tool: "echo", arguments_json: JSON.stringify({ text: "legacy" }) });',
          'return `${listed.tools[0].name}|${one.text}|${two.text}|${legacy.text}`;',
        ].join("\n");
        res.write(
          frame({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: JSON.stringify({ code }) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      } else {
        res.write(
          frame({
            ...base,
            choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }],
          }),
        );
        res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      }
      res.write(frame({ ...base, choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }));
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => server.listen(modelPort, "127.0.0.1", () => resolve(server)));
}

const model = await startModel();
const h = await createNovaHarness({
  prefix: "nova-codemode",
  env: {
    NOVA_MEMORY_VECTORS: "off",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "stub-model",
    NOVA_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
    NOVA_API_KEY: "{{SECRET_stub3n8q}}",
  },
});
const { check, call } = h;

try {
  const mcpDir = join(h.dataDir, "mcp");
  mkdirSync(mcpDir, { recursive: true });
  writeFileSync(
    join(mcpDir, "servers.json"),
    JSON.stringify({
      mcpServers: {
        echo: {
          command: process.execPath,
          args: [join(h.root, "scripts", "fixtures", "mcp-echo-server.mjs")],
        },
      },
    }),
    "utf8",
  );

  await h.start();
  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  check("the first account registers as admin", reg.body?.user?.role, "admin");
  const csrf = reg.body?.csrf;

  const mcpStatus = await call("/api/mcp", {}, csrf);
  check("the echo MCP server is configured", mcpStatus.body?.servers?.[0]?.name, "echo");

  const created = await call(
    "/api/conversations",
    { method: "POST", body: JSON.stringify({ title: "codemode" }) },
    csrf,
  );
  const conversationId = created.body?.conversation?.id;
  check("a conversation is created", typeof conversationId, "string");

  const asked = await call(
    `/api/conversations/${encodeURIComponent(conversationId)}/ask`,
    { method: "POST", body: JSON.stringify({ text: "run the echo script", timeoutMs: 120_000 }) },
    csrf,
  );
  check("the turn is answered", asked.body?.status ?? asked.body?.reason, "done");

  const page = await call(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=50`,
    {},
    csrf,
  );
  const entries = page.body?.entries ?? [];
  const codemodeResult = entries.find(
    (entry) => entry.kind === "pi.tool-result" && entry.model?.[0]?.toolName === "codemode",
  );
  const resultText = (codemodeResult?.model?.[0]?.content ?? [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
  check("the codemode tool result is committed", Boolean(codemodeResult), true);
  check("the script called MCP twice and returned all results", resultText.includes("echo|alpha|beta|legacy"), true);

  const timeline = await call(
    `/api/conversations/${encodeURIComponent(conversationId)}/timeline?limit=100`,
    {},
    csrf,
  );
  const toolItems = (timeline.body?.items ?? []).filter((item) => item.role === "tool");
  check("the flight recorder shows the codemode tool", toolItems.some((item) => item.toolName === "codemode"), true);
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  console.error(h.log.text.slice(-4_000));
  process.exitCode = 1;
} finally {
  model.close();
  await h.stop();
}
