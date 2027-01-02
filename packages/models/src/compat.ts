/**
 * Provider quirks that the generic OpenAI-compatible adapter has to honor.
 * DeepSeek chat documents json_object (not json_schema) and a host with no /v1.
 * Anthropic's adapter appends /v1/messages, so a /v1 base URL must be stripped.
 */

export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;

export function isDeepSeekEndpoint(provider: string, baseUrl = ""): boolean {
  return provider === "deepseek" || /api\.deepseek\.com/i.test(baseUrl);
}

export function jsonFormatFor(
  provider: string,
  baseUrl = "",
): "json_schema" | "json_object" {
  return isDeepSeekEndpoint(provider, baseUrl) ? "json_object" : "json_schema";
}

/** Prefix used by adapters: OpenAI-compat adds /chat/completions; Anthropic adds /v1/messages. */
export function normalizeProviderBaseUrl(provider: string, baseUrl: string): string {
  let url = baseUrl.replace(/\/+$/, "");
  if (provider === "anthropic" || /api\.anthropic\.com/i.test(url)) {
    url = url.replace(/\/v1$/i, "");
  }
  if (isDeepSeekEndpoint(provider, url)) {
    url = url.replace(/\/v1$/i, "");
  }
  return url;
}

export function anthropicMessagesUrl(baseUrl: string): string {
  return `${normalizeProviderBaseUrl("anthropic", baseUrl)}/v1/messages`;
}

export function chatCompletionsUrl(provider: string, baseUrl: string): string {
  return `${normalizeProviderBaseUrl(provider, baseUrl)}/chat/completions`;
}
