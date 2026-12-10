# Docker Sandbox & Per-Bot Router

## Sub-features
- `DockerSandboxProvider` builds hardened persistent per-bot containers with workspace bind mount and named home volume
- `ExecutionRouter` isolates `workspaceDir`, `containerName`, and `homeVolume` per `userId + botId`, falling back to account workspace when no `botId` is bound

## How to get to it (user POV)
Configure `NOVA_SANDBOX=docker` with `NOVA_SANDBOX_IMAGE=nova-agent:latest` and run commands or tools across two different bots.

## Driving it

Run `npm test` (`src/sandbox/docker.test.ts` and
`src/sandbox/execution-router.test.ts`); per-bot isolation is also asserted
over HTTP by `npm run test:multiuser`.

## Gotchas
- Requires a running Docker daemon on the host to actually execute `docker run`/`docker exec`. On hosts without a running Docker daemon, unit tests verify argument construction, naming isolation, and router scoping.
