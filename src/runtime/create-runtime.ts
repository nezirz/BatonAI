import type { AgentTool } from "../agent/tool-registry.js";
import { AgentEngine } from "../agent/agent-engine.js";
import { ToolRegistry } from "../agent/tool-registry.js";
import type { DiscoverableProvider, ManagedProviderConfig } from "../models/model-manager.js";
import { createManagedProviders, ModelManager } from "../models/model-manager.js";
import type { ModelCatalogStore } from "../models/catalog-store.js";
import { ModelManagementService } from "../models/model-management-service.js";
import { TaskHistoryStore } from "../agent/task-history-store.js";
import type { ProviderKind } from "../providers/base/types.js";
import type { SecretStore } from "../secrets/secret-store.js";
import { ModelRouter, type RoutableModel } from "../router/model-router.js";

export interface BatonRuntimeOptions {
  /** Supply these directly for a transient runtime, or load them from `catalog`. */
  providers?: ManagedProviderConfig[];
  models?: RoutableModel[];
  catalog?: ModelCatalogStore;
  secrets: SecretStore;
  tools?: AgentTool[];
}

export interface BatonRuntime {
  providers: Map<ProviderKind, DiscoverableProvider>;
  models: ModelManager;
  router: ModelRouter;
  tools: ToolRegistry;
  agent: AgentEngine;
  modelManagement?: ModelManagementService;
  history?: TaskHistoryStore;
}

/** Compose the existing runtime parts once; feature code receives this shared instance. */
export async function createBatonRuntime(options: BatonRuntimeOptions): Promise<BatonRuntime> {
  const providerConfigs = options.providers ?? options.catalog?.listProviders();
  const models = options.models ?? options.catalog?.listModels();
  if (!providerConfigs || !models) throw new Error("Provide a catalog or both provider and model configuration");
  const providers = await createManagedProviders(providerConfigs, options.secrets);
  const router = new ModelRouter(models);
  for (const provider of providers.values()) router.register(provider);

  const tools = new ToolRegistry();
  for (const tool of options.tools ?? []) tools.register(tool);
  const history = options.catalog ? new TaskHistoryStore(options.catalog) : undefined;

  return {
    providers,
    models: new ModelManager(models, providers),
    router,
    tools,
    agent: new AgentEngine(router, tools, history),
    ...(options.catalog ? { modelManagement: new ModelManagementService(options.catalog, options.secrets) } : {}),
    ...(history ? { history } : {})
  };
}
