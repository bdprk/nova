# Health & Multi-User Auth

## Sub-features
- `/api/health` readiness endpoint
- First-user registration creates `admin`; subsequent registration creates `member`
- Session cookie + CSRF token issuance

## How to get to it (user POV)
Open `http://127.0.0.1:<port>/` in a browser or call `/api/auth/register` and `/api/auth/me` via HTTP.

## Driving it

Run `npm run test:multiuser` — it registers an admin and a member via
`POST /api/auth/register`, asserts both roles, and checks session/CSRF
issuance and the CSRF gate.

## Gotchas
- Mutating endpoints require the `x-nova-csrf` header matching the `nova_csrf` cookie.
- Running against a non-empty `NOVA_DATA_DIR` will already have an admin user; always use a fresh temp dir for clean verification.
