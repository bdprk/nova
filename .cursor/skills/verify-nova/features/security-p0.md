# P0 Security Hardening

## Sub-features
- Non-admin users are rejected (`403`) on `POST /api/admin/model/test`
- Private / cloud metadata `baseUrl` (`169.254.169.254`, `127.0.0.1`, `*.internal`) is rejected (`400`) on `POST /api/admin/model/test`
- Starting `nova` with `NOVA_HOST=0.0.0.0` and `NOVA_SANDBOX=local` fails fast unless `NOVA_ALLOW_LOCAL=1`
- `MicrosandboxProvider` derives a workspace-scoped VM name instead of sharing `"nova"`

## How to get to it (user POV)
Sign in as a non-admin member and attempt to test a model config, or attempt to test a cloud metadata endpoint as admin, or launch the server bound to `0.0.0.0` with `NOVA_SANDBOX=local`.

## Driving it

- `npm test` runs `src/security-p0.test.ts` (SSRF guard, sandbox startup guard).
- `npm run test:multiuser` asserts the 403 admin gate, the SSRF `400` on
  `/api/admin/model`, and per-bot computer isolation over real HTTP.

## Gotchas
- If `NOVA_ALLOW_PRIVATE_FETCH=true` is set in the environment, private `baseUrl` checks are intentionally bypassed (e.g., for local Ollama). Ensure it is unset during verification.
