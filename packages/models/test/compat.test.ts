/**
 * Provider-compat: DeepSeek json_object, schema fallback, Anthropic URL join,
 * probe timeout, and json_object rendering.
 */
import { describe, expect, test } from "bun:test";

import { buildOpenAiRequest, completeOpenAiCompat } from "../src/openai";
import { completeAnthropic } from "../src/anthropic";
import { renderForCapability } from "../src/render";
import { gatewayComplete } from "../src/gateway";
import { probeModel, ProbeTimeoutError } from "../src/probe";
import { DEFAULT_PROBE_TIMEOUT_MS } from "../src/compat";
import { ALL_CAPABLE } from "../src/types";
import { SpendRecorder } from "../src/spend";
import { jsonFormatFor, normalizeProviderBaseUrl, anthropicMessagesUrl, chatCompletionsUrl } from "../src/compat";
import { baseRequest, sseResponse } from "./helpers";
import type { Catalog } from "../src/catalog";
import type { CompletionRequest } from "../src/types";

const ATTRIB = { thread_id: "t", job_id: "j", task_id: null };

describe("provider URL and JSON format mapping", () => {
  test("DeepSeek chat uses json_object and a host with no /v1", () => {
    expect(jsonFormatFor("deepseek", "https://api.deepseek.com")).toBe("json_object");
    expect(normalizeProviderBaseUrl("deepseek", "https://api.deepseek.com/v1")).toBe("https://api.deepseek.com");
    expect(chatCompletionsUrl("deepseek", "https://api.deepseek.com")).toBe("https://api.deepseek.com/chat/completions");
    const body = buildOpenAiRequest(
      baseRequest({
        model: { provider: "deepseek", id: "deepseek-flash" },
        jsonSchema: { name: "plan", schema: { type: "object" } },
        jsonFormat: "json_object",
      }),
      { baseUrl: "https://api.deepseek.com" },
    );
    expect(body.response_format).toEqual({ type: "json_object" });
  });

  test("OpenAI-compat default stays json_schema", () => {
    const body = buildOpenAiRequest(
      baseRequest({ jsonSchema: { name: "plan", schema: { type: "object" } } }),
    );
    expect((body.response_format as { type: string }).type).toBe("json_schema");
  });

  test("Anthropic env-style /v1 base does not become /v1/v1/messages", () => {
    expect(normalizeProviderBaseUrl("anthropic", "https://api.anthropic.com/v1")).toBe("https://api.anthropic.com");
    expect(anthropicMessagesUrl("https://api.anthropic.com/v1")).toBe("https://api.anthropic.com/v1/messages");
    expect(anthropicMessagesUrl("https://api.anthropic.com")).toBe("https://api.anthropic.com/v1/messages");
  });
});

describe("json_object rendering inlines the schema", () => {
  test("schema stays on the request and is also written into the prompt", () => {
    const rendered = renderForCapability(
      baseRequest({
        jsonSchema: { name: "hivekit_plan", schema: { type: "object", required: ["intent"] } },
        jsonFormat: "json_object",
      }),
      ALL_CAPABLE,
    );
    expect(rendered.jsonSchema?.name).toBe("hivekit_plan");
    expect(rendered.system).toContain("STRICT JSON");
    expect(rendered.system).toContain("intent");
  });
});

describe("adapter retries when a provider rejects schema mode or temperature", () => {
  test("json_schema 400 retries as json_object and still returns text", async () => {
    const formats: string[] = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { response_format?: { type: string } };
      formats.push(body.response_format?.type ?? "none");
      if (body.response_format?.type === "json_schema") {
        return new Response("response_format json_schema is not supported", { status: 400 });
      }
      return sseResponse([JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' } }] })]);
    }) as typeof fetch;

    const out = await completeOpenAiCompat(
      baseRequest({ jsonSchema: { name: "plan", schema: { type: "object" } } }),
      { baseUrl: "http://stub", apiKey: "sk-test", fetchFn },
    );
    expect(formats).toEqual(["json_schema", "json_object"]);
    expect(out.text).toContain("ok");
  });

  test("temperature 400 retries without temperature rather than failing the job", async () => {
    let sawTemp = 0;
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { temperature?: number };
      if (body.temperature !== undefined) {
        sawTemp++;
        return new Response("temperature is not supported", { status: 400 });
      }
      return sseResponse([JSON.stringify({ choices: [{ delta: { content: "pong" } }] })]);
    }) as typeof fetch;
    const out = await completeOpenAiCompat(
      baseRequest({ temperature: 0.2 }),
      { baseUrl: "http://stub", apiKey: "sk-test", fetchFn },
    );
    expect(sawTemp).toBe(1);
    expect(out.text).toBe("pong");
  });
});

describe("capability probe timeout", () => {
  test("default lens timeout is well above the old 3s cap", async () => {
    expect(DEFAULT_PROBE_TIMEOUT_MS).toBeGreaterThan(3000);
    let seen = 0;
    await probeModel({ id: "slow/think", provider: "deepseek" }, ATTRIB, {
      complete: async (req: CompletionRequest) => {
        seen = req.timeoutMs;
        return {
          text: 'RIG {"ping":"pong"} {"a":1} ZEBRA_NEEDLE_73 I_UNDERSTAND',
          toolCalls: [],
          usage: { tokensIn: 1, tokensOut: 1 },
          usageEstimated: false,
          servedModelId: "slow/think",
          stopReason: "stop",
        };
      },
      models: new Map(),
      ttlMs: 60_000,
    });
    expect(seen).toBe(DEFAULT_PROBE_TIMEOUT_MS);
  });

  test("a timed-out probe fails with a clear error instead of a silent degrade", async () => {
    const catalog: Catalog = new Map();
    await expect(
      gatewayComplete(baseRequest({ model: { provider: "deepseek", id: "deepseek-flash" } }), {
        registry: () => ({ provider: "deepseek", baseUrl: "https://api.deepseek.com", apiKey: "sk-test" }),
        catalog,
        spend: new SpendRecorder(),
        capabilityTtlMs: 60_000,
        probeTimeoutMs: 25,
        fetchFn: (async () => {
          throw new Error("The operation was aborted");
        }) as typeof fetch,
      }),
    ).rejects.toThrow(/capability probe timed out after 25ms/);
  });

  test("ProbeTimeoutError names the model and the configured timeout", () => {
    const err = new ProbeTimeoutError("deepseek-flash", 20_000, new Error("aborted"));
    expect(err.message).toContain("deepseek-flash");
    expect(err.message).toContain("20000ms");
    expect(err.message).toContain("capability_probe_timeout_ms");
  });
});

describe("probe does not claim native tools the worker never sends", () => {
  test("nativeTools stays false even when the model emits a tool call", async () => {
    const sentTools: boolean[] = [];
    const { record } = await probeModel({ id: "m/tools", provider: "openai_compat" }, ATTRIB, {
      complete: async (req) => {
        sentTools.push(Boolean(req.tools?.length));
        return {
          text: 'RIG {"ping":"pong"} {"a":1} ZEBRA_NEEDLE_73 I_UNDERSTAND',
          toolCalls: [{ name: "probe_echo_tool", argsJson: '{"ok":true}' }],
          usage: { tokensIn: 1, tokensOut: 1 },
          usageEstimated: false,
          servedModelId: "m/tools",
          stopReason: "stop",
        };
      },
      models: new Map(),
      ttlMs: 60_000,
    });
    expect(sentTools.every((v) => v === false)).toBe(true);
    expect(record.vector.nativeTools).toBe(false);
  });
});

describe("Anthropic adapter URL", () => {
  test("base URL with /v1 still posts to /v1/messages once", async () => {
    let url = "";
    const fetchFn = (async (u: unknown) => {
      url = String(u);
      return sseResponse([JSON.stringify({ type: "content_block_delta", delta: { text: "hi" } })]);
    }) as typeof fetch;
    await completeAnthropic(baseRequest({ model: { provider: "anthropic", id: "claude" } }), {
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "sk-ant",
      fetchFn,
    });
    expect(url).toBe("https://api.anthropic.com/v1/messages");
  });
});
