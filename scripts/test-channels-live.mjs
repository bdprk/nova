/**
 * Live channel probe from the machine nova runs on.
 *
 * The unit tests stub `fetch`, so they cannot tell a correct adapter from one
 * that is pointed at a dead host. This script builds each adapter with
 * deliberately invalid credentials and asks it to probe. A working adapter
 * answers with the platform's own rejection ("Unauthorized", "appid invalid",
 * …) in about a second; a broken one throws, hangs, or fails DNS.
 *
 * QR-paired channels (WhatsApp, WeChat) cannot be exercised without a phone, so
 * they only have to answer "not linked yet" rather than throwing.
 *
 * Without `NOVA_CHANNEL_PROBE_LIVE=1` this only checks adapters that stay
 * offline. The credentialed platforms are skipped, because the developer
 * machine these tests usually run on may be unable to reach them at all; run it
 * on the server that will host nova to prove that path.
 *
 *   node --import tsx scripts/test-channels-live.mjs
 */
import { createTelegramAdapter } from "../src/channels/telegram.ts";
import { createDiscordAdapter } from "../src/channels/discord.ts";
import { createFeishuAdapter } from "../src/channels/feishu.ts";
import { createDingTalkAdapter } from "../src/channels/dingtalk.ts";
import { createQQAdapter } from "../src/channels/qq.ts";
import { createWhatsAppAdapter } from "../src/channels/whatsapp.ts";
import { createWeChatAdapter } from "../src/channels/wechat.ts";

const tmp = process.env.NOVA_CHANNEL_PROBE_DIR ?? "/tmp/nova-channel-probe";
const noop = () => {};

/** Each entry: the adapter, and whether the platform must reject the fake credential itself. */
const live = process.env.NOVA_CHANNEL_PROBE_LIVE === "1";

const credentialCases = [
  ["telegram", createTelegramAdapter({ botToken: "123456:invalid-token" }, tmp, noop), "credential"],
  ["discord", createDiscordAdapter({ botToken: "invalid-token" }, tmp, noop), "credential"],
  ["feishu", createFeishuAdapter({ appId: "cli_invalid", appSecret: "invalid" }, tmp, noop), "credential"],
  ["dingtalk", createDingTalkAdapter({ clientId: "invalid", clientSecret: "invalid" }, tmp, noop), "credential"],
  ["qq", createQQAdapter({ appId: "invalid", clientSecret: "invalid" }, tmp, noop), "credential"],
];
const cases = [
  ...(live ? credentialCases : []),
  ["whatsapp", createWhatsAppAdapter({}, tmp, noop), "unlinked"],
  ["wechat", createWeChatAdapter({}, tmp, noop), "unlinked"],
];

if (!live) {
  console.log("SKIP  live platform probes (set NOVA_CHANNEL_PROBE_LIVE=1 on the server).");
}

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

for (const [name, adapter, kind] of cases) {
  const started = Date.now();
  let outcome;
  try {
    outcome = await adapter.probe();
  } catch (error) {
    outcome = { ok: false, error: `threw: ${error instanceof Error ? error.message : String(error)}` };
  }
  const elapsed = Date.now() - started;
  if (kind === "credential") {
    check(`${name} reaches its platform and is rejected on the key`, outcome.ok, false);
    check(`${name} returns the platform's own error`, typeof outcome.error === "string" && outcome.error.length > 0 && !outcome.error.startsWith("threw"), true);
    check(`${name} answers within ten seconds`, elapsed < 10_000, true);
    console.log(`      ${name}: ${outcome.error} (${elapsed} ms)`);
  } else {
    check(`${name} reports it needs pairing instead of throwing`, outcome.ok === false && typeof outcome.error === "string" && !outcome.error.startsWith("threw"), true);
    console.log(`      ${name}: ${outcome.error} (${elapsed} ms)`);
  }
}

const failed = results.filter((entry) => !entry.ok).length;
if (failed > 0) process.exitCode = 1;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
