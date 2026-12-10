---
name: verify-nova
description: "Verify the nova personal agent server end-to-end: launch an isolated instance from an empty data dir, run health/doctor checks, drive real HTTP/auth/P0-security flows, capture surviving evidence, and cleanly tear down."
---

# Verify Nova

The checks live in scripts, not in this file. Run them from the repo root:

```sh
npm test                # unit tests (memory, policy, sandbox, guard, ...)
npm run test:multiuser  # HTTP e2e: auth, admin gates, CSRF, shard isolation
npm run test:ui         # headless Chrome over CDP: drawers, workspace, canvases
```

`scripts/test-multiuser.mjs` boots a real server on a temporary data dir and
asserts the P0 security surface (non-admin `403` on `/api/admin/model*`,
SSRF `400`, per-bot computer isolation, shard layout). `scripts/test-ui.mjs`
drives the web client over the DevTools protocol. Both write their own
evidence and clean up after themselves.

Isolation rule for any manual run: never reuse the user's `data/` directory or
port `4317`. Use a dedicated `NOVA_PORT`, `NOVA_DATA_DIR`, and `NOVA_WORKSPACE`.
