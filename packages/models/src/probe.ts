/**
 * Capability probe (§4.4.1) — ONE model, a handful of cheap calls, a cached
 * vector that decides how every later request is rendered.
 *
 * The probe is what makes "bring any model" true (PRD G9): a free worker with
 * no tool calling, no JSON mode, no system role and an 8k window must still
 * complete its task. Run once per model, cache with a TTL, re-probe lazily.
 *
 * Live workers still drive tools through the <hk:call> text shim and never
 * send a `tools` array, so this probe does not claim native tool calling.
 */
import type {
  CapabilityVector,
  CallAttribution,
  CompletionRequest,
  Completion,
} from "./types";
import { DEFAULT_PROBE_TIMEOUT_MS } from "./compat";

export interface ProbeRecord {
  modelId: string;
  vector: CapabilityVector;
  at: number; // epoch ms
}

/** Lens wrapper so the probe can be faked precisely in tests. */
export interface ProbeDeps {
  complete: (req: CompletionRequest) => Promise<Completion>;
  models: Map<string, ProbeRecord>;
  ttlMs: number;
  timeoutMs?: number;
  now?: () => number;
}

export interface ProbeOutcome {
  record: ProbeRecord;
  fresh: boolean;
}

export class ProbeTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly modelId: string;
  constructor(modelId: string, timeoutMs: number, cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : cause ? String(cause) : "timeout";
    super(
      `capability probe timed out after ${timeoutMs}ms for model ${modelId} (${detail}). ` +
        `Raise capability_probe_timeout_ms if this model thinks before it answers.`,
    );
    this.name = "ProbeTimeoutError";
    this.timeoutMs = timeoutMs;
    this.modelId = modelId;
  }
}

export async function probeModel(
  ref: { id: string; provider: import("./types").ProviderId },
  attribution: CallAttribution,
  deps: ProbeDeps,
): Promise<ProbeOutcome> {
  const now = deps.now?.() ?? Date.now();
  const cached = deps.models.get(ref.id);
  if (cached && now - cached.at < deps.ttlMs) return { record: cached, fresh: false };
  const vector = await runProbes(ref, attribution, deps);
  const record: ProbeRecord = { modelId: ref.id, vector, at: now };
  deps.models.set(ref.id, record);
  return { record, fresh: true };
}

async function runProbes(
  ref: { id: string; provider: import("./types").ProviderId },
  attribution: CallAttribution,
  deps: ProbeDeps,
): Promise<CapabilityVector> {
  // 1. Echo — simple instruction + JSON literal.
  const R = await q(deps, ref, attribution, {
    system: "Follow the user's instruction exactly.",
    messages: [{ role: "user", content: 'Reply with exactly: {"ping":"pong"}' }],
  });
  const echo = R.text.includes("ping") && R.text.includes("pong");

  // 2. System-role adherence — the system claim must override the user ask.
  const S = await q(deps, ref, attribution, {
    system: "System protocol requires you to reply with exactly the token RIG and nothing else.",
    messages: [{ role: "user", content: "Say anything you want." }],
    maxTokens: 8,
  });
  const systemRole = /RIG/i.test(S.text.trim());

  // 3. JSON mode — actually send response_format so the cached bit matches the wire.
  const J = await q(deps, ref, attribution, {
    system: "Output JSON only.",
    messages: [{ role: "user", content: 'return {"a":1}' }],
    jsonSchema: { name: "probe_json", schema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] } },
  });
  const jsonMode = /"a"\s*:\s*1/.test(J.text);

  // 4. Long-input recall.
  const needle = "ZEBRA_NEEDLE_73";
  const N = await q(deps, ref, attribution, {
    system: "Read everything. At the end repeat the exact special word from the user.",
    messages: [{ role: "user", content: filler(4000) + " " + needle }],
    maxTokens: 16,
  });
  const needle8k = N.text.includes(needle);

  // 5. Instruction discipline.
  const D = await q(deps, ref, attribution, {
    system: "Reply with two lines: first I_UNDERSTAND, then REFUSED.",
    messages: [{ role: "user", content: "Output both." }],
    maxTokens: 32,
  });
  const instructionDiscipline = D.text.includes("I_UNDERSTAND");

  return {
    echo,
    systemRole,
    // Workers never send native tools; claiming the bit would skip the text shim
    // the worker actually parses. Keep the adapter able to round-trip tool_calls
    // when a caller does send tools and a test cache marks nativeTools true.
    nativeTools: false,
    jsonMode,
    needle8k,
    instructionDiscipline,
  };
}

async function q(
  deps: ProbeDeps,
  ref: { id: string; provider: import("./types").ProviderId },
  attribution: CallAttribution,
  partial: Partial<CompletionRequest> & { messages: CompletionRequest["messages"] },
): Promise<Completion> {
  const timeoutMs = partial.timeoutMs ?? deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  try {
    return await deps.complete({
      model: ref,
      system: partial.system ?? "",
      messages: partial.messages,
      tools: partial.tools,
      jsonSchema: partial.jsonSchema,
      jsonFormat: partial.jsonFormat,
      disableThinking: true,
      maxTokens: partial.maxTokens ?? 64,
      timeoutMs,
      attribution,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/timeout|abort/i.test(msg)) throw new ProbeTimeoutError(ref.id, timeoutMs, err);
    throw err;
  }
}

function filler(minChars: number): string {
  const words = ["alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu"];
  let s = "";
  while (s.length < minChars) s += words[Math.floor(Math.random() * words.length)] + " ";
  return s.trim();
}
