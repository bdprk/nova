/**
 * Recall benchmark for the memory ranker.
 *
 * 40 memories, 40 queries. Each query names the memory it must return in the
 * top three. Cases cover exact English, exact CJK, paraphrase, typo, tag-only,
 * and distractor-heavy sets so a regression in the ranker shows up as a number
 * rather than a feeling.
 *
 *   node scripts/bench-memory.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemorySearch } from "../src/memory/search.ts";

const now = Date.now();
let counter = 0;

function memory(text, kind, tags, scope = "global") {
  counter += 1;
  return {
    id: `m${counter}`,
    text,
    kind,
    scope,
    tags,
    confidence: 0.9,
    revision: 1,
    createdAt: now - counter * 3_600_000,
    updatedAt: now - counter * 3_600_000,
    source: "bench",
  };
}

const items = [
  memory("The user prefers concise Chinese answers with the conclusion first.", "preference", ["style"]),
  memory("Releases ship on Friday afternoons, never on a Monday.", "procedure", ["release"]),
  memory("The production deploy target is a Huawei Cloud VPS in Singapore.", "fact", ["deploy", "infra"]),
  memory("The staging database is reset every Sunday at 03:00.", "procedure", ["database"]),
  memory("Alice owns the billing service and is the escalation contact.", "person", ["billing"]),
  memory("The team decided to drop Redis and keep a single SQLite file.", "decision", ["architecture"]),
  memory("Never force-push to main; open a pull request instead.", "preference", ["git"]),
  memory("The mobile client is built with MyGo and WebView2, not Electron.", "decision", ["desktop"]),
  memory("Invoices are generated on the first business day of the month.", "procedure", ["billing"]),
  memory("The API rate limit is 600 requests per minute per account.", "fact", ["api"]),
  memory("用户希望回答先给结论，再给细节，不要长篇大论。", "preference", ["风格"]),
  memory("每周五下午发版，周一不发版。", "procedure", ["发版"]),
  memory("生产环境部署在阿里云杭州的服务器上。", "fact", ["部署"]),
  memory("数据库每天凌晨两点做一次全量备份。", "procedure", ["数据库"]),
  memory("王工负责支付模块，出问题先找他。", "person", ["支付"]),
  memory("团队决定不再使用 MongoDB，统一用 PostgreSQL。", "decision", ["架构"]),
  memory("代码评审必须至少一个人通过才能合并。", "preference", ["流程"]),
  memory("前端使用原生 JavaScript，不引入构建工具。", "decision", ["前端"]),
  memory("报销单每月十号之前提交。", "procedure", ["财务"]),
  memory("接口超时时间设置为三十秒。", "fact", ["接口"]),
  memory("The user dislikes emoji in formal documents.", "preference", ["style", "writing"]),
  memory("The incident channel is #ops-alerts on Slack.", "fact", ["incident"]),
  memory("Backups are encrypted with age before leaving the host.", "procedure", ["backup", "security"]),
  memory("Bob is on vacation until the end of March.", "event", ["calendar"]),
  memory("The pricing page was rewritten in November to remove the free tier.", "event", ["pricing"]),
  memory("Search uses an offline hash embedding, not an external API.", "decision", ["memory", "search"]),
  memory("The desktop installer is signed with the team certificate.", "fact", ["desktop"]),
  memory("Feature flags live in a JSON file, not a database table.", "decision", ["flags"]),
  memory("客户要求所有数据必须留在境内，不能出境。", "preference", ["合规"]),
  memory("日志保留十四天，超过就自动轮转删除。", "procedure", ["日志"]),
  memory("The onboarding email goes out two hours after signup.", "procedure", ["onboarding"]),
  memory("The design system uses a single accent colour and no gradients.", "preference", ["design"]),
  memory("Nightly builds run at 01:30 and publish to the internal registry.", "procedure", ["ci"]),
  memory("The support mailbox is monitored only on weekdays.", "fact", ["support"]),
  memory("We rejected GraphQL because the team is small and REST is enough.", "decision", ["api"]),
  memory("Secrets are injected at runtime and never written to the repo.", "preference", ["security"]),
  memory("The weekly review happens Thursday at 10:00 for thirty minutes.", "event", ["meeting"]),
  memory("Charts use the same palette as the marketing site.", "preference", ["design"]),
  memory("The old deploy target was a local Windows machine.", "fact", ["deploy"]),
  memory("Documents are written in English; chat replies are in Chinese.", "preference", ["language"]),
];

const cases = [
  ["concise Chinese answers", "m1"],
  ["when do releases ship", "m2"],
  ["where is production deployed", "m3"],
  ["staging database reset schedule", "m4"],
  ["who owns billing", "m5"],
  ["did we drop Redis", "m6"],
  ["force push policy", "m7"],
  ["is the desktop Electron", "m8"],
  ["invoice generation date", "m9"],
  ["api rate limit", "m10"],
  ["回答风格", "m11"],
  ["发版时间", "m12"],
  ["生产服务器在哪", "m13"],
  ["备份时间", "m14"],
  ["支付模块负责人", "m15"],
  ["数据库选型", "m16"],
  ["合并代码需要几个人评审", "m17"],
  ["前端技术栈", "m18"],
  ["报销截止日期", "m19"],
  ["接口超时设置", "m20"],
  ["emoji in documents", "m21"],
  ["incident alert channel", "m22"],
  ["backup encryption", "m23"],
  ["when is Bob back", "m24"],
  ["pricing free tier", "m25"],
  ["search embedding provider", "m26"],
  ["installer signing", "m27"],
  ["feature flags storage", "m28"],
  ["数据出境合规", "m29"],
  ["日志保留多久", "m30"],
  ["deploymnt target", "m3"],
  ["relese schedule", "m2"],
  ["memry embedding", "m26"],
  ["baackup encryption", "m23"],
  ["deploy", "m3"],
  ["security", "m23"],
  ["design", "m32"],
  ["api", "m10"],
  ["database", "m4"],
  ["release", "m2"],
];

async function run(mode) {
  const dataDir = mkdtempSync(join(tmpdir(), `nova-bench-${mode}-`));
  const search = createMemorySearch({
    mode,
    indexPath: join(dataDir, "vectors.sqlite"),
    embeddingDim: 256,
  });
  let top1 = 0;
  let top3 = 0;
  const misses = [];
  for (const [query, expected] of cases) {
    const result = await search.search(items, query, { limit: 3 });
    const ids = result.items.map((item) => item.id);
    const rank = ids.indexOf(expected);
    if (rank === 0) top1 += 1;
    if (rank >= 0) top3 += 1;
    else misses.push({ query, expected, got: ids });
  }
  search.index?.close();
  rmSync(dataDir, { recursive: true, force: true });
  return { mode, top1, top3, misses };
}

const total = cases.length;
const percent = (value) => `${((value / total) * 100).toFixed(1)}%`;
console.log(`memories: ${items.length}, queries: ${total}\n`);

const results = [];
for (const mode of ["off", "lexical"]) {
  // "off" is keyword-only; "lexical" adds the offline hash vectors.
  results.push(await run(mode));
}

let top3 = 0;
for (const result of results) {
  console.log(`${result.mode.padEnd(8)} top-1: ${result.top1}/${total} (${percent(result.top1)}) · top-3: ${result.top3}/${total} (${percent(result.top3)})`);
  if (result.misses.length > 0) {
    for (const miss of result.misses) {
      console.log(`  miss "${miss.query}" → expected ${miss.expected}, got [${miss.got.join(", ")}]`);
    }
  }
  top3 = Math.max(top3, result.top3);
}

// A ranker that cannot put the right memory in the top three for most of these
// is broken; the gate is deliberately below the current score so it only
// catches real regressions.
const ok = top3 / total >= 0.85;
process.exitCode = ok ? 0 : 1;
