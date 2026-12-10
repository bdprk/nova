# Nova Verification Feature Map

| Feature | File | Coverage |
|---|---|---|
| Health & Multi-User Auth | [health-and-auth.md](health-and-auth.md) | `/api/health`, `/api/auth/register`, admin vs member roles |
| P0 Security Hardening | [security-p0.md](security-p0.md) | `/api/admin/model/test` 403 & SSRF block, `local` non-loopback startup guard, microsandbox naming |
| Docker Sandbox & Per-Bot Router | [sandbox-and-router.md](sandbox-and-router.md) | `DockerSandboxProvider`, `ExecutionRouter` per-bot isolation, `GET /api/bots/:id/computer` |
| Web UI & UX Enhancements | [web-ui-and-ux.md](web-ui-and-ux.md) | Static asset integrity (`index.html` → `serveStatic`), `ux-enhancements.js`, command palette & undo toast |
