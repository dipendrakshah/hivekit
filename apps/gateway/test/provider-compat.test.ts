/**
 * One OpenAI-compatible provider, including DeepSeek, can complete a plan and
 * a worker turn. Also covers vault keys, sampling limits, and cross-provider fallback.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";

import { openDb } from "../src/db";
import { Vault } from "../src/vault";
import { MasterRuntime, type RuntimeDeps } from "../src/runtime";
import type { Catalog, ProbeRecord } from "@hivekit/models";
import { ALL_CAPABLE } from "@hivekit/models";
import {
  deriveEnvModels,
  KNOWN_PROVIDER_BASE,
  providerVaultRef,
  resolveProviderApiKey,
  resolveRoleFallback,
} from "../src/models-boot";
import { loadConfig } from "../src/config";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const e of events) controller.enqueue(encoder.encode(`data: ${e}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

function memoryVault() {
  const rows = new Map<string, Uint8Array>();
  return new Vault(
    {
      get: (ref) => (rows.has(ref) ? { ciphertext: rows.get(ref)! } : null),
      set: (ref, ct) => void rows.set(ref, ct),
      delete: (ref) => void rows.delete(ref),
    },
    "provider-compat-master-key",
  );
}

const PLAN = {
  intent: "say hello back",
  tasks: [{ title: "greet", objective: "reply to operator", kind: "actor", success: "greeting delivered." }],
};
const RESULT = { status: "ok", findings: [], artifacts: [], notes: "hi", blockers: [], success_claimed: true };

function probeOrJobReply(body: Record<string, unknown>): Response {
  const messages = (body.messages as Array<{ content?: string }> | undefined) ?? [];
  const blob = `${messages.map((m) => m.content ?? "").join("\n")}\n${JSON.stringify(body.response_format ?? "")}`;
  if (blob.includes("ZEBRA_NEEDLE_73")) {
    return sseResponse([JSON.stringify({ choices: [{ delta: { content: "ZEBRA_NEEDLE_73" } }] })]);
  }
  if (blob.includes("I_UNDERSTAND")) {
    return sseResponse([JSON.stringify({ choices: [{ delta: { content: "I_UNDERSTAND\nREFUSED" } }] })]);
  }
  if (blob.includes("exactly the token RIG")) {
    return sseResponse([JSON.stringify({ choices: [{ delta: { content: "RIG" } }] })]);
  }
  if (blob.includes("probe_json") || blob.includes('return {"a":1}')) {
    return sseResponse([JSON.stringify({ choices: [{ delta: { content: '{"a":1}' } }] })]);
  }
  if (blob.includes("ping")) {
    return sseResponse([JSON.stringify({ choices: [{ delta: { content: '{"ping":"pong"}' } }] })]);
  }
  if (blob.includes("You are the MASTER") || blob.includes("hivekit_plan")) {
    return sseResponse([JSON.stringify({ choices: [{ delta: { content: JSON.stringify(PLAN) } }] })]);
  }
  return sseResponse([JSON.stringify({ choices: [{ delta: { content: JSON.stringify(RESULT) } }] })]);
}

describe("DeepSeek completes a plan and a worker turn", () => {
  test("first use probes, plans with json_object, and finishes the worker", async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const db = openDb(":memory:");
    db.query("INSERT INTO threads (id, slug, title, workspace_path) VALUES ('thread-1','t1','T','/tmp/t1')").run();
    mkdirSync("/tmp/hk-deepseek-test", { recursive: true });

    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ url: String(url), body });
      if (body.tools) throw new Error("worker/probe must not send native tools");
      const format = body.response_format as { type?: string } | undefined;
      if (format?.type === "json_schema") throw new Error("DeepSeek chat must not receive json_schema");
      return probeOrJobReply(body);
    }) as typeof fetch;

    const deps: RuntimeDeps = {
      db,
      threadsDir: "/tmp/hk-deepseek-test",
      models: {
        master: { provider: "deepseek", model: "deepseek-flash", temperature: 0.2, max_tokens: 1111 },
        worker: { provider: "deepseek", model: "deepseek-flash", temperature: 0.4, max_tokens: 2222 },
      },
      providers: { deepseek: { base_url: "https://api.deepseek.com" } },
      apiKeyFor: () => "sk-deepseek-test",
      catalog: new Map() as Catalog,
      limits: { max_workers_per_job: 2, tool_calls_per_worker: 8 },
      broadcast: () => {},
      memoryBlockFor: () => "",
      instructionsFor: () => "Be terse.",
      onDelta: () => {},
      fetchFn,
    };

    const rt = new MasterRuntime(deps);
    const id = await rt.startJob("thread-1", "hello");
    expect((rt.getJob(id) as { status: string }).status).toBe("done");

    expect(seen.length).toBeGreaterThanOrEqual(7);
    for (const s of seen) {
      expect(s.url).toBe("https://api.deepseek.com/chat/completions");
    }
    const planCall = seen.find((s) => JSON.stringify(s.body.messages).includes("You are the MASTER"));
    expect(planCall).toBeDefined();
    expect((planCall!.body.response_format as { type: string }).type).toBe("json_object");
    expect(planCall!.body.temperature).toBe(0.2);
    expect(planCall!.body.max_tokens).toBe(1111);
    const workerCall = seen.find((s) => JSON.stringify(s.body.messages).includes("You execute ONE task"));
    expect(workerCall).toBeDefined();
    expect(workerCall!.body.temperature).toBe(0.4);
    expect(workerCall!.body.max_tokens).toBe(2222);
    const probeCalls = seen.filter((s) => s.body.thinking);
    expect(probeCalls.length).toBeGreaterThan(0);
    expect(probeCalls.every((s) => (s.body.thinking as { type: string }).type === "disabled")).toBe(true);
  });
});

describe("cross-provider fallback", () => {
  test("master on openrouter falls back to deepseek on 500", async () => {
    const urls: string[] = [];
    const db = openDb(":memory:");
    db.query("INSERT INTO threads (id, slug, title, workspace_path) VALUES ('thread-1','t1','T','/tmp/t1')").run();
    mkdirSync("/tmp/hk-fallback-test", { recursive: true });

    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      urls.push(String(url));
      if (String(url).includes("openrouter.ai")) {
        return new Response("upstream exploded", { status: 500 });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return probeOrJobReply(body);
    }) as typeof fetch;

    const caps = new Map<string, ProbeRecord>(
      ["openrouter/auto", "deepseek-flash"].map((id) => [id, { modelId: id, vector: { ...ALL_CAPABLE }, at: Date.now() }]),
    );
    const rt = new MasterRuntime({
      db,
      threadsDir: "/tmp/hk-fallback-test",
      models: {
        master: { provider: "openrouter", model: "openrouter/auto", fallback: "deepseek-flash", fallbackProvider: "deepseek" },
        worker: { provider: "deepseek", model: "deepseek-flash" },
      },
      providers: {
        openrouter: { base_url: "https://openrouter.ai/api/v1" },
        deepseek: { base_url: "https://api.deepseek.com" },
      },
      apiKeyFor: (p) => (p === "openrouter" || p === "deepseek" ? `sk-${p}` : null),
      catalog: new Map(),
      limits: { max_workers_per_job: 2, tool_calls_per_worker: 8 },
      broadcast: () => {},
      memoryBlockFor: () => "",
      instructionsFor: () => "",
      onDelta: () => {},
      fetchFn,
      capabilities: caps,
    });
    const id = await rt.startJob("thread-1", "hello");
    expect((rt.getJob(id) as { status: string }).status).toBe("done");
    expect(urls.some((u) => u === "https://openrouter.ai/api/v1/chat/completions")).toBe(true);
    expect(urls.some((u) => u === "https://api.deepseek.com/chat/completions")).toBe(true);
  });
});

describe("provider keys: vault then env", () => {
  test("vault ref wins over the environment", async () => {
    const vault = memoryVault();
    await vault.set(providerVaultRef("deepseek"), "vault-deepseek-key");
    const key = await resolveProviderApiKey("deepseek", {
      vault,
      env: { DEEPSEEK_API_KEY: "env-deepseek-key" },
    });
    expect(key).toBe("vault-deepseek-key");
  });

  test("env fills in when the vault is empty", async () => {
    const key = await resolveProviderApiKey("openrouter", {
      vault: memoryVault(),
      env: { OPENROUTER_API_KEY: "env-or-key" },
    });
    expect(key).toBe("env-or-key");
  });
});

describe("env-only boot discovers DeepSeek and keeps Anthropic on the host root", () => {
  test("DEEPSEEK_API_KEY derives master+worker against https://api.deepseek.com", async () => {
    const providers: Record<string, { base_url: string }> = {};
    const derived = await deriveEnvModels({
      hasConfiguredModels: false,
      env: { DEEPSEEK_API_KEY: "sk-ds" },
      providers,
    });
    expect(derived?.master.provider).toBe("deepseek");
    expect(derived?.master.model).toBe("deepseek-flash");
    expect(providers.deepseek?.base_url).toBe("https://api.deepseek.com");
    expect(KNOWN_PROVIDER_BASE.deepseek).toBe("https://api.deepseek.com");
    expect(KNOWN_PROVIDER_BASE.anthropic).toBe("https://api.anthropic.com");
  });

  test("example config documents DeepSeek with no /v1", () => {
    const yaml = readFileSync(join(import.meta.dir, "../../../config/hivekit.example.yaml"), "utf8");
    expect(yaml).toContain("base_url: https://api.deepseek.com");
    expect(yaml).not.toContain("https://api.deepseek.com/v1");
    const dir = mkdtempSync(join(tmpdir(), "hk-ex-"));
    const p = join(dir, "hivekit.yaml");
    writeFileSync(p, yaml);
    const cfg = loadConfig({ HIVEKIT_CONFIG: p });
    expect(cfg.providers.deepseek?.base_url).toBe("https://api.deepseek.com");
  });

  test("fallback_provider crosses providers", () => {
    expect(resolveRoleFallback({ provider: "openrouter", fallback: "deepseek-flash", fallback_provider: "deepseek" })).toEqual({
      provider: "deepseek",
      model: "deepseek-flash",
    });
    expect(resolveRoleFallback({ provider: "openrouter", fallback: { provider: "deepseek", model: "deepseek-flash" } })).toEqual({
      provider: "deepseek",
      model: "deepseek-flash",
    });
  });
});
