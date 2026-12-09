import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuthStore } from "./store.ts";
import { clearModelConfig, publicModelConfig, readModelConfig, writeModelConfig } from "./model-config.ts";
import { HttpError } from "../http.ts";

function tempStore(): { store: AuthStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "nova-model-config-"));
  return { store: AuthStore.open(dir), dir };
}

test("nothing is stored until the admin saves a model", () => {
  const { store, dir } = tempStore();
  try {
    assert.equal(readModelConfig(store), undefined);
    assert.equal(publicModelConfig(store), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saving keeps the key out of the public view", () => {
  const { store, dir } = tempStore();
  try {
    writeModelConfig(store, {
      provider: "openrouter",
      model: "deepseek/deepseek-chat",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-test-value",
    });

    assert.deepEqual(readModelConfig(store), {
      provider: "openrouter",
      model: "deepseek/deepseek-chat",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-test-value",
    });

    const shown = publicModelConfig(store);
    assert.equal(shown?.provider, "openrouter");
    assert.equal(shown?.hasApiKey, true);
    assert.equal(JSON.stringify(shown).includes("sk-test-value"), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saving without a key keeps the key already stored", () => {
  const { store, dir } = tempStore();
  try {
    writeModelConfig(store, { provider: "openai", model: "gpt-4o-mini", apiKey: "sk-first" });
    writeModelConfig(store, { provider: "openai", model: "gpt-4o" });
    assert.equal(readModelConfig(store)?.apiKey, "sk-first");
    assert.equal(readModelConfig(store)?.model, "gpt-4o");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicit wire is stored and shown, and an unknown wire is refused", () => {
  const { store, dir } = tempStore();
  try {
    writeModelConfig(store, {
      provider: "gateway",
      model: "claude-sonnet",
      baseUrl: "https://gateway.example/v1",
      wire: "anthropic",
    });
    assert.equal(readModelConfig(store)?.wire, "anthropic");
    assert.equal(publicModelConfig(store)?.wire, "anthropic");
    assert.throws(
      () => writeModelConfig(store, { provider: "gateway", model: "x", wire: "soap" }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearing removes every stored field", () => {
  const { store, dir } = tempStore();
  try {
    writeModelConfig(store, { provider: "openai", model: "gpt-4o", apiKey: "sk-first" });
    clearModelConfig(store);
    assert.equal(readModelConfig(store), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid input is rejected before it reaches the store", () => {
  const { store, dir } = tempStore();
  try {
    assert.throws(
      () => writeModelConfig(store, { provider: "bad provider", model: "gpt-4o" }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
    assert.throws(
      () => writeModelConfig(store, { provider: "openai", model: "gpt-4o", baseUrl: "file:///etc/passwd" }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
    assert.equal(readModelConfig(store), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
