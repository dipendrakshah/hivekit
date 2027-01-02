/**
 * Provider key lookup and env-only model derivation.
 *
 * Keys resolve vault-first (`provider.<name>.api_key`), then `${NAME}_API_KEY`.
 * Env-only boot matches the OpenRouter pattern: whichever known key exists
 * selects that provider's documented base URL.
 */
import type { Vault } from "./vault";
import type { RoleModelConfig } from "./config";
import { normalizeProviderBaseUrl } from "@hivekit/models";

export const KNOWN_PROVIDER_BASE: Record<string, string> = {
  zai: "https://api.z.ai/api/paas/v4",
  openrouter: "https://openrouter.ai/api/v1",
  // DeepSeek first-party examples use the host with no /v1.
  deepseek: "https://api.deepseek.com",
  // Anthropic adapter appends /v1/messages — do not include /v1 here.
  anthropic: "https://api.anthropic.com",
};

export const ENV_MODEL_CANDIDATES: Array<{ provider: string; model: string }> = [
  { provider: "zai", model: "glm-5.3-flash" },
  { provider: "openrouter", model: "openrouter/auto" },
  { provider: "deepseek", model: "deepseek-flash" },
  { provider: "anthropic", model: "claude-sonnet-4-5" },
];

export function providerVaultRef(provider: string): string {
  return `provider.${provider}.api_key`;
}

export function envApiKey(provider: string, env: NodeJS.ProcessEnv): string | null {
  const envName = `${provider.toUpperCase()}_API_KEY`;
  const aliases: Record<string, string> = { Z_AI_API_KEY: "ZAI_API_KEY", GLM_API_KEY: "ZAI_API_KEY" };
  return env[envName] ?? (aliases[envName] ? env[aliases[envName]] : null) ?? null;
}

export async function resolveProviderApiKey(
  provider: string,
  opts: { vault?: Vault; env?: NodeJS.ProcessEnv; redactor?: { register(secret: string): void } },
): Promise<string | null> {
  if (opts.vault) {
    const fromVault = await opts.vault.get(providerVaultRef(provider));
    if (fromVault) {
      opts.redactor?.register(fromVault);
      return fromVault;
    }
  }
  const fromEnv = envApiKey(provider, opts.env ?? process.env);
  if (fromEnv) opts.redactor?.register(fromEnv);
  return fromEnv;
}

export function resolveRoleFallback(
  role: Pick<RoleModelConfig, "provider" | "fallback" | "fallback_provider">,
): { provider: string; model: string } | null {
  if (!role.fallback) return null;
  if (typeof role.fallback === "object") {
    return {
      provider: role.fallback.provider ?? role.fallback_provider ?? role.provider,
      model: role.fallback.model,
    };
  }
  return {
    provider: role.fallback_provider ?? role.provider,
    model: role.fallback,
  };
}

export async function deriveEnvModels(opts: {
  hasConfiguredModels: boolean;
  vault?: Vault;
  env: NodeJS.ProcessEnv;
  redactor?: { register(secret: string): void };
  providers: Record<string, { base_url: string }>;
}): Promise<{ master: RoleModelConfig; worker: RoleModelConfig } | null> {
  if (opts.hasConfiguredModels) return null;
  for (const candidate of ENV_MODEL_CANDIDATES) {
    const key = await resolveProviderApiKey(candidate.provider, opts);
    if (!key) continue;
    const base = KNOWN_PROVIDER_BASE[candidate.provider];
    if (!base) continue;
    opts.providers[candidate.provider] = {
      base_url: normalizeProviderBaseUrl(candidate.provider, base),
    };
    const role: RoleModelConfig = { provider: candidate.provider, model: candidate.model };
    return { master: role, worker: { ...role } };
  }
  return null;
}

export async function preloadProviderKeys(
  providers: string[],
  opts: { vault?: Vault; env?: NodeJS.ProcessEnv; redactor?: { register(secret: string): void } },
): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  for (const provider of new Set(providers.filter(Boolean))) {
    const key = await resolveProviderApiKey(provider, opts);
    if (key) keys.set(provider, key);
  }
  return keys;
}
