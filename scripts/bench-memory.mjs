/**
 * Recall benchmark for the memory ranker.
 *
 * 40 curated memories, 73 queries, and optional synthetic distractors at
 * 200, 500, 1,000 and 2,000 items. Each query names the memory it should
 * return in the top five. Cases cover exact English, exact CJK, paraphrase,
 * typo, tag-only, and distractor-heavy sets so a regression in the ranker
 * shows up as a number rather than a feeling.
 *
 *   node scripts/bench-memory.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemorySearch } from "../src/memory/search.ts";

const now = Date.now();
let counter = 0;

function memory(text, kind, tags, scope = "account") {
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
  ["what is the release day", "m2"],
  ["where does production run", "m3"],
  ["staging reset cadence", "m4"],
  ["billing escalation owner", "m5"],
  ["Redis decision", "m6"],
  ["main branch rule", "m7"],
  ["desktop framework", "m8"],
  ["invoice date", "m9"],
  ["rate limit", "m10"],
  ["回答先给结论", "m11"],
  ["周五发版", "m12"],
  ["服务器位置", "m13"],
  ["备份频率", "m14"],
  ["支付负责人", "m15"],
  ["PostgreSQL 迁移", "m16"],
  ["评审人数", "m17"],
  ["前端框架", "m18"],
  ["报销时间", "m19"],
  ["超时配置", "m20"],
  ["Slack incident channel", "m22"],
  ["age encryption", "m23"],
  ["Bob 休假", "m24"],
  ["免费层取消", "m25"],
  ["hash embedding", "m26"],
  ["安装包签名", "m27"],
  ["feature flag 存储", "m28"],
  ["数据留在境内", "m29"],
  ["日志轮转", "m30"],
  ["夜间构建时间", "m33"],
  ["GraphQL 被拒绝", "m35"],
  ["周会时间", "m37"],
  ["旧部署目标", "m39"],
  ["文档语言", "m40"],
];

const DISTRACTOR_TERMS = [
  "deploy", "release", "backup", "database", "billing", "review", "api", "design",
  "security", "logs", "incident", "pricing", "invoice", "support", "meeting",
  "日志", "备份", "部署", "发版", "数据库", "报销", "接口", "前端", "支付", "周会", "文档",
];

function buildCorpus(scale) {
  const corpus = [...items];
  let index = 0;
  while (corpus.length < scale) {
    const terms = [0, 1, 2, 3].map((offset) => DISTRACTOR_TERMS[(index * 7 + offset * 5) % DISTRACTOR_TERMS.length]);
    index += 1;
    corpus.push({
      id: `d${index}`,
      text: `${terms.join(" ")} note ${index} archive zxq${index}.`,
      kind: "fact",
      scope: "account",
      tags: [],
      confidence: 0.5,
      revision: 1,
      createdAt: now - (1_000 + index) * 3_600_000,
      updatedAt: now - (1_000 + index) * 3_600_000,
      source: "bench",
    });
  }
  return corpus;
}

async function run(label, options, corpus) {
  const dataDir = mkdtempSync(join(tmpdir(), `nova-bench-${label}-`));
  const search = createMemorySearch({
    mode: options.mode,
    ...(options.ranking !== undefined ? { ranking: options.ranking } : {}),
    ...(options.rerank !== undefined ? { rerank: options.rerank } : {}),
    indexPath: join(dataDir, "vectors.sqlite"),
    embeddingDim: 256,
  });
  const buildStarted = performance.now();
  await search.prepare(corpus);
  const buildMs = performance.now() - buildStarted;
  let top1 = 0;
  let top3 = 0;
  let reciprocalRank = 0;
  let ndcg = 0;
  let elapsedMs = 0;
  const misses = [];
  for (const [query, expected] of cases) {
    const started = performance.now();
    const result = await search.search(corpus, query, { limit: 5 });
    elapsedMs += performance.now() - started;
    const ids = result.items.map((item) => item.id);
    const rank = ids.indexOf(expected);
    if (rank === 0) top1 += 1;
    if (rank >= 0 && rank < 3) top3 += 1;
    if (rank >= 0 && rank < 5) {
      reciprocalRank += 1 / (rank + 1);
      ndcg += 1 / Math.log2(rank + 2);
    } else {
      misses.push({ query, expected, got: ids });
    }
  }
  search.index?.close();
  rmSync(dataDir, { recursive: true, force: true });
  return { label, scale: corpus.length, top1, top3, reciprocalRank, ndcg, buildMs, elapsedMs, misses };
}

const total = cases.length;
const percent = (value) => `${((value / total) * 100).toFixed(1)}%`;
console.log(`base memories: ${items.length}, queries: ${total}\n`);

const rerankBaseUrl = process.env.NOVA_RERANK_BASE_URL;
const rerankModel = process.env.NOVA_RERANK_MODEL;
const rerankEnabled = Boolean(rerankBaseUrl && rerankModel);
const configs = [
  { label: "off", mode: "off" },
  { label: "lexical", mode: "lexical" },
  { label: "rrf", mode: "lexical", ranking: "rrf" },
  ...(rerankEnabled
    ? [{
        label: "lexical+rerank",
        mode: "lexical",
        rerank: {
          mode: "remote",
          baseUrl: rerankBaseUrl,
          ...(process.env.NOVA_RERANK_API_KEY ? { apiKey: process.env.NOVA_RERANK_API_KEY } : {}),
          model: rerankModel,
          ...(process.env.NOVA_RERANK_TIMEOUT_MS ? { timeoutMs: Number(process.env.NOVA_RERANK_TIMEOUT_MS) } : {}),
          ...(process.env.NOVA_RERANK_CANDIDATES ? { candidates: Number(process.env.NOVA_RERANK_CANDIDATES) } : {}),
        },
      }]
    : []),
];
if (!rerankEnabled) {
  console.log("rerank: not configured; set NOVA_RERANK_BASE_URL and NOVA_RERANK_MODEL to measure lexical+rerank.\n");
}

const scales = process.env.NOVA_BENCH_SCALES
  ? process.env.NOVA_BENCH_SCALES.split(",").map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value >= 40)
  : [40, 200, 500, 1_000, 2_000];
const allResults = [];
for (const scale of scales) {
  const corpus = buildCorpus(scale);
  console.log(`== memories: ${corpus.length} ==`);
  const results = [];
  for (const config of configs) {
    results.push(await run(config.label, config, corpus));
  }
  for (const result of results) {
    console.log(
      `${result.label.padEnd(14)} top-1: ${result.top1}/${total} (${percent(result.top1)}) · ` +
        `top-3: ${result.top3}/${total} (${percent(result.top3)}) · ` +
        `MRR@5: ${(result.reciprocalRank / total).toFixed(3)} · ` +
        `NDCG@5: ${(result.ndcg / total).toFixed(3)} · ` +
        `query: ${(result.elapsedMs / total).toFixed(2)} ms · build: ${result.buildMs.toFixed(0)} ms · misses: ${result.misses.length}`,
    );
    if (corpus.length === items.length && result.misses.length > 0) {
      for (const miss of result.misses) {
        console.log(`  miss "${miss.query}" → expected ${miss.expected}, got [${miss.got.join(", ")}]`);
      }
    }
  }
  allResults.push(...results);
  console.log("");
}

// The default hybrid ranker is the gate: a regression that only preserves an
// experimental mode's score must not pass as a healthy build.
const hybrid = allResults.find((result) => result.label === "lexical" && result.scale === items.length);
const ok = hybrid !== undefined && hybrid.top3 / total >= 0.85;
process.exitCode = ok ? 0 : 1;
