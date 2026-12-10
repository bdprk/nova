import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDockerRunArgs, deriveDockerScope } from "./docker.ts";

describe("DockerSandboxProvider helpers", () => {
  it("derives valid, distinct Docker container and home volume names per scope", () => {
    const a = deriveDockerScope("user-1:bot-alpha");
    const b = deriveDockerScope("user-1:bot-beta");
    const c = deriveDockerScope("user-2:bot-alpha");

    assert.notEqual(a.containerName, b.containerName);
    assert.notEqual(a.containerName, c.containerName);
    assert.notEqual(a.homeVolume, b.homeVolume);
    assert.match(a.containerName, /^nova-[a-z0-9-]+-[a-f0-9]{12}$/);
    assert.match(a.homeVolume, /^nova-home-[a-z0-9-]+-[a-f0-9]{12}$/);
  });

  it("builds hardened docker run args with network isolation by default", () => {
    const args = buildDockerRunArgs({
      containerName: "nova-u1-b1-abcdef123456",
      homeVolume: "nova-home-u1-b1-abcdef123456",
      workspaceDir: "/srv/nova/users/u1/bots/b1/workspace",
      image: "nova-agent:latest",
      network: "deny",
      scopeHash: "abcdef123456",
      limits: { cpus: 2, memory: "2g", pidsLimit: 512, shmSize: "512m" },
    });

    assert.ok(args.includes("--cap-drop"));
    assert.ok(args.includes("ALL"));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--shm-size"));
    assert.ok(args.includes("512m"));
    assert.ok(args.includes("--network"));
    assert.equal(args[args.indexOf("--network") + 1], "none");
    assert.ok(args.includes("nova.managed=true"));
    assert.equal(args[args.length - 1], "nova-agent:latest");
  });

  it("uses configured network when network is allow", () => {
    const args = buildDockerRunArgs({
      containerName: "nova-u1-b1-abcdef123456",
      homeVolume: "nova-home-u1-b1-abcdef123456",
      workspaceDir: "/srv/nova/users/u1/bots/b1/workspace",
      image: "nova-agent:latest",
      network: "allow",
      allowNetworkName: "nova-bots",
      scopeHash: "abcdef123456",
    });

    assert.equal(args[args.indexOf("--network") + 1], "nova-bots");
  });
});
