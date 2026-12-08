import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

const agentDir = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const modelsConfig = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")) as {
  providers: Record<string, {
    api: string;
    baseUrl: string;
    apiKey?: string;
    compat?: Record<string, unknown>;
    models: Array<Record<string, unknown>>;
  }>;
};
const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
  defaultProvider?: string;
  defaultModel?: string;
};

const providerId = settings.defaultProvider ?? "magpie";
const config = modelsConfig.providers[providerId];
if (!config) throw new Error(`Provider ${providerId} not found in ${join(agentDir, "models.json")}`);

const models = createModels();
models.setProvider(
  createProvider({
    id: providerId,
    name: providerId,
    auth: {
      apiKey: {
        name: `${providerId} API key`,
        resolve: async () => ({ auth: { apiKey: config.apiKey }, source: "pi models.json" }),
      },
    },
    models: config.models.map((entry) => {
      const raw = entry as {
        id: string;
        name?: string;
        contextWindow?: number;
        maxTokens?: number;
        reasoning?: boolean;
        input?: Array<"text" | "image">;
        cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
        thinkingLevelMap?: Record<string, string | null>;
      };
      return {
        id: raw.id,
        name: raw.name ?? raw.id,
        api: "openai-completions",
        provider: providerId,
        baseUrl: config.baseUrl,
        reasoning: raw.reasoning ?? false,
        input: raw.input ?? ["text"],
        cost: {
          input: raw.cost?.input ?? 0,
          output: raw.cost?.output ?? 0,
          cacheRead: raw.cost?.cacheRead ?? 0,
          cacheWrite: raw.cost?.cacheWrite ?? 0,
        },
        contextWindow: raw.contextWindow ?? 128_000,
        maxTokens: raw.maxTokens ?? 16_384,
        thinkingLevelMap: raw.thinkingLevelMap,
        compat: config.compat as never,
      } satisfies Model<"openai-completions">;
    }),
    api: openAICompletionsApi(),
  }),
);

const modelId = process.env.AEDOT_MODEL ?? settings.defaultModel;
const model = models.getModel(providerId, modelId ?? "");
if (!model) throw new Error(`Model ${modelId} not found; available: ${models.getModels(providerId).map((m) => m.id).join(", ")}`);

console.log(`provider=${providerId} model=${model.id} baseUrl=${model.baseUrl}`);
const response = await models.completeSimple(
  model,
  {
    messages: [{ role: "user", content: "Reply with exactly the word: pong", timestamp: Date.now() }],
  },
);
const text = response.content.filter((block) => block.type === "text").map((block) => block.text).join("");
console.log(`stopReason=${response.stopReason} text=${JSON.stringify(text)}`);
if (response.stopReason === "error") {
  console.error(response.errorMessage);
  process.exitCode = 1;
}