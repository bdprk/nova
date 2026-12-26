<p align="center">
  <img src="logo.svg" width="120" alt="nova">
</p>

# nova

A durable, self-hosted personal agent. Every account gets its own isolated
store — chats, structured memory, skills, MCP tools, workspace, and policy —
reachable from the web client, CLI, or seven IM platforms.

## Screenshots

![nova desktop](docs/screenshots/desktop.png)

![Bots](docs/screenshots/bots.png)

![Group chat](docs/screenshots/group.png)

![Memory](docs/screenshots/memory.png)

## Quick start

Requires Node.js 24+ and a model provider.

```bash
npm install
npm start
```

Open `http://127.0.0.1:4317`, register the first account (admin), then pick a
model in **Settings → Model**. `npm run demo` boots a throwaway instance without
any model key.

## What it does

- **Durable chats** — every message, tool call, and checkpoint commits to SQLite; a restart resumes where it stopped.
- **Bots and groups** — named assistants with their own identity and voice; bind a chat to one bot or a group with `@mentions`.
- **Structured memory** — typed, scoped, versioned memory with hybrid recall and an approval inbox.
- **Skills, MCP, goals, reminders, routines** — extensible tools, MCP servers, multi-turn goals, scheduled tasks.
- **Private workspace and canvases** — sandboxed file tools and self-contained HTML microapps.
- **Policy and approvals** — allow/ask/deny rules before tools and file changes, durable across restarts.
- **Seven IM channels** — Feishu, Telegram, Discord, DingTalk, QQ, WeChat, WhatsApp.
- **Web UI + CLI** — dependency-free browser client and terminal client over the same API.

## Docs

[Architecture](docs/ARCHITECTURE.md) · [Design](docs/DESIGN.md) · [Performance](docs/PERFORMANCE.md) · [Multi-user](docs/MULTIUSER.md) · [Channels](docs/CHANNELS.md) · [Canvases](docs/CANVASES.md) · [Deployment](deploy/)

Screenshots are captured from a live instance; run `npm run screenshots` to regenerate them.

## License

MIT. See [LICENSE](LICENSE).
