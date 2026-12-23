import type { ProviderKind } from "./types.js";

/** Trust local inference only for loopback endpoints that cannot route off-device. */
export function isProviderEndpointLocal(provider: ProviderKind, baseUrl?: string): boolean {
  if (provider === "anthropic" || provider === "openai") return false;
  const endpoint = baseUrl ?? (provider === "ollama" ? "http://127.0.0.1:11434" : undefined);
  if (!endpoint) return false;
  try {
    const hostname = new URL(endpoint).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return hostname === "localhost" || hostname === "::1" || hostname.startsWith("127.");
  } catch { return false; }
}
