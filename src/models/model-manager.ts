import type { LLMProvider } from "../providers/base/provider.js";
import type { DiscoveredModel, ModelDescriptor, ProviderConfig, ProviderKind } from "../providers/base/types.js";
import { AnthropicProvider } from "../providers/anthropic/anthropic-provider.js";
import { OllamaProvider } from "../providers/ollama/ollama-provider.js";
import { OpenAICompatibleProvider, OpenAIProvider } from "../providers/openai/openai-provider.js";
import type { SecretStore } from "../secrets/secret-store.js";

export interface ManagedProviderConfig {
  kind: ProviderKind;
  baseUrl?: string;
  /** Keychain account key. Defaults to `${kind}:api-key` for cloud providers. */
  credentialKey?: string;
}

export interface ModelConnectionState {
  provider: ProviderKind;
  status: "connected" | "unavailable";
  checkedAt: string;
  error?: string;
  availableModelIds: string[];
  availableModels?: DiscoveredModel[];
}

export interface ModelManagerSnapshot<TModel extends ModelDescriptor = ModelDescriptor> {
  models: TModel[];
  providers: ModelConnectionState[];
}

export interface DiscoverableProvider extends LLMProvider {
  listModels(): Promise<string[]>;
  discoverModels?(): Promise<DiscoveredModel[]>;
}

/**
 * Runtime model inventory and provider health checks. Providers can report
 * partial discovery metadata; context sizes and missing capability fields stay
 * explicit catalog data because providers do not report them consistently.
 */
export class ModelManager<TModel extends ModelDescriptor = ModelDescriptor> {
  private readonly connections = new Map<ProviderKind, ModelConnectionState>();
  constructor(private readonly models: TModel[], private readonly providers: Map<ProviderKind, DiscoverableProvider>) {}

  async refresh(): Promise<ModelManagerSnapshot<TModel>> {
    await Promise.all([...this.providers.entries()].map(async ([kind, provider]) => {
      try {
        const availableModels = provider.discoverModels ? await provider.discoverModels() : undefined;
        const availableModelIds = availableModels?.map(model => model.id) ?? await provider.listModels();
        this.connections.set(kind, { provider: kind, status: "connected", checkedAt: new Date().toISOString(), availableModelIds, ...(availableModels ? { availableModels } : {}) });
      } catch (error) {
        this.connections.set(kind, { provider: kind, status: "unavailable", checkedAt: new Date().toISOString(), availableModelIds: [], error: error instanceof Error ? error.message : String(error) });
      }
    }));
    return this.snapshot();
  }

  snapshot(): ModelManagerSnapshot<TModel> {
    return { models: [...this.models], providers: [...this.connections.values()] };
  }
}

/** Build adapters from non-secret settings and secrets read from Keychain. */
export async function createManagedProviders(configs: ManagedProviderConfig[], secrets: SecretStore): Promise<Map<ProviderKind, DiscoverableProvider>> {
  const providers = new Map<ProviderKind, DiscoverableProvider>();
  for (const config of configs) {
    if (providers.has(config.kind)) throw new Error(`Provider already configured: ${config.kind}`);
    const credentialKey = config.credentialKey ?? `${config.kind}:api-key`;
    const apiKey = config.kind === "ollama" ? undefined : await secrets.get(credentialKey);
    const providerConfig: ProviderConfig = { ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
    let provider: DiscoverableProvider;
    switch (config.kind) {
      case "ollama": provider = new OllamaProvider(providerConfig); break;
      case "anthropic": provider = new AnthropicProvider(providerConfig); break;
      case "openai": provider = new OpenAIProvider(providerConfig); break;
      case "compatible": provider = new OpenAICompatibleProvider(providerConfig); break;
      default: throw new Error(`Unsupported provider: ${String(config.kind)}`);
    }
    providers.set(config.kind, provider);
  }
  return providers;
}
