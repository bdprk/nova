import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createDingTalkAdapter } from "./dingtalk.ts";
import { createDiscordAdapter } from "./discord.ts";
import { createFeishuAdapter } from "./feishu.ts";
import { createQQAdapter } from "./qq.ts";
import { createTelegramAdapter } from "./telegram.ts";
import { createWeChatAdapter } from "./wechat.ts";
import { createWhatsAppAdapter } from "./whatsapp.ts";
import type { ChannelAdapter } from "./types.ts";

const realFetch = globalThis.fetch;

type StubResponse = { ok: boolean; status: number; body: unknown } | Error;

function stubFetch(responses: StubResponse[]): { calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let index = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), ...(init ? { init } : {}) });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (next instanceof Error) throw next;
    return {
      ok: next.ok,
      status: next.status,
      text: async () => (typeof next.body === "string" ? next.body : JSON.stringify(next.body)),
    } as Response;
  }) as typeof fetch;
  return { calls };
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

function requireProbe(adapter: ChannelAdapter): () => Promise<unknown> {
  assert.equal(typeof adapter.probe, "function", "adapter must expose probe()");
  return adapter.probe as () => Promise<unknown>;
}

test("telegram probe reports the bot username", async () => {
  const adapter = createTelegramAdapter({ botToken: "123:abc" }, "");
  stubFetch([{ ok: true, status: 200, body: { ok: true, result: { username: "my_bot" } } }]);

  assert.deepEqual(await requireProbe(adapter)(), { ok: true, identity: "@my_bot" });
});

test("telegram probe falls back to the bot first name", async () => {
  const adapter = createTelegramAdapter({ botToken: "123:abc" }, "");
  stubFetch([{ ok: true, status: 200, body: { ok: true, result: { first_name: "Nova Bot" } } }]);

  assert.deepEqual(await requireProbe(adapter)(), { ok: true, identity: "Nova Bot" });
});

test("telegram probe turns a 401 into a failure result", async () => {
  const adapter = createTelegramAdapter({ botToken: "123:abc" }, "");
  stubFetch([{ ok: false, status: 401, body: { ok: false, description: "Unauthorized" } }]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.equal(result.error, "Unauthorized");
});

test("telegram probe turns a thrown network error into a failure result", async () => {
  const adapter = createTelegramAdapter({ botToken: "123:abc" }, "");
  stubFetch([new Error("getaddrinfo ENOTFOUND api.telegram.org")]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /ENOTFOUND/);
});

test("discord probe returns username#discriminator", async () => {
  const adapter = createDiscordAdapter({ botToken: "discord-token" }, "");
  const stub = stubFetch([{ ok: true, status: 200, body: { username: "nova", discriminator: "1234" } }]);

  assert.deepEqual(await requireProbe(adapter)(), { ok: true, identity: "nova#1234" });
  assert.equal(stub.calls[0]?.url, "https://discord.com/api/v10/users/@me");
  assert.deepEqual(stub.calls[0]?.init?.headers, { authorization: "Bot discord-token" });
});

test("discord probe drops the discriminator when it is zero", async () => {
  const adapter = createDiscordAdapter({ botToken: "discord-token" }, "");
  stubFetch([{ ok: true, status: 200, body: { username: "nova", discriminator: "0" } }]);

  assert.deepEqual(await requireProbe(adapter)(), { ok: true, identity: "nova" });
});

test("discord probe turns a 401 into a failure result", async () => {
  const adapter = createDiscordAdapter({ botToken: "bad-token" }, "");
  stubFetch([{ ok: false, status: 401, body: { message: "401: Unauthorized", code: 0 } }]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /401/);
});

test("discord probe turns a thrown network error into a failure result", async () => {
  const adapter = createDiscordAdapter({ botToken: "discord-token" }, "");
  stubFetch([new Error("socket hang up")]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /socket hang up/);
});

test("feishu probe accepts a tenant access token and reports the app id", async () => {
  const adapter = createFeishuAdapter({ appId: "cli_123", appSecret: "secret" }, "");
  stubFetch([{ ok: true, status: 200, body: { code: 0, tenant_access_token: "t-abc" } }]);

  assert.deepEqual(await requireProbe(adapter)(), { ok: true, identity: "cli_123" });
});

test("feishu probe rejects a non-zero response code", async () => {
  const adapter = createFeishuAdapter({ appId: "cli_123", appSecret: "bad" }, "");
  stubFetch([{ ok: true, status: 200, body: { code: 10003, msg: "invalid app_secret" } }]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.equal(result.error, "invalid app_secret");
});

test("feishu probe turns a 401 into a failure result", async () => {
  const adapter = createFeishuAdapter({ appId: "cli_123", appSecret: "bad" }, "");
  stubFetch([{ ok: false, status: 401, body: { msg: "unauthorized" } }]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.equal(result.error, "unauthorized");
});

test("feishu probe turns a thrown network error into a failure result", async () => {
  const adapter = createFeishuAdapter({ appId: "cli_123", appSecret: "secret" }, "");
  stubFetch([new Error("connect ETIMEDOUT")]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /ETIMEDOUT/);
});

test("dingtalk probe reports the client id", async () => {
  const adapter = createDingTalkAdapter({ clientId: "ding-123", clientSecret: "secret" }, "");
  stubFetch([{ ok: true, status: 200, body: { accessToken: "token", expireIn: 7200 } }]);

  assert.deepEqual(await requireProbe(adapter)(), { ok: true, identity: "ding-123" });
});

test("dingtalk probe fails when no access token comes back", async () => {
  const adapter = createDingTalkAdapter({ clientId: "ding-123", clientSecret: "bad" }, "");
  stubFetch([{ ok: true, status: 200, body: { code: "InvalidAuthentication", message: "bad secret" } }]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.equal(result.error, "bad secret");
});

test("qq probe reports the app id", async () => {
  const adapter = createQQAdapter({ appId: "1024", clientSecret: "secret" }, "");
  stubFetch([{ ok: true, status: 200, body: { access_token: "token", expires_in: 7200 } }]);

  assert.deepEqual(await requireProbe(adapter)(), { ok: true, identity: "1024" });
});

test("qq probe fails when the token endpoint rejects the credentials", async () => {
  const adapter = createQQAdapter({ appId: "1024", clientSecret: "bad" }, "");
  stubFetch([{ ok: false, status: 401, body: { message: "invalid client secret" } }]);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.equal(result.error, "invalid client secret");
});

test("wechat probe requires an onboarded bot token", async () => {
  const adapter = createWeChatAdapter({}, "");

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Bot token/);
});

test("whatsapp probe reports a linked account without opening a socket", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-probe-"));
  const authDir = join(dataDir, "channels", "whatsapp-auth");
  await mkdir(authDir, { recursive: true });
  await writeFile(
    join(authDir, "creds.json"),
    JSON.stringify({ registered: true, me: { id: "15551234567:7@s.whatsapp.net", name: "Nova" } }),
  );
  const adapter = createWhatsAppAdapter({}, dataDir);

  assert.deepEqual(await requireProbe(adapter)(), { ok: true, identity: "Nova" });
});

test("whatsapp probe fails before the QR is scanned", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-probe-"));
  const adapter = createWhatsAppAdapter({}, dataDir);

  const result = (await requireProbe(adapter)()) as { ok: boolean; error?: string };
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /scan the QR/);
});
