import type { LLMProvider } from "../providers/base/provider.js";
import type { ChatChunk, ChatRequest, ModelDescriptor, TaskKind } from "../providers/base/types.js";
import { isProviderEndpointLocal } from "../providers/base/locality.js";
import { compactTextContext } from "../providers/base/text-context.js";

export interface RoutableModel extends ModelDescriptor {
  local: boolean;
  tasks?: TaskKind[];
  priority?: number;
}

export interface RoutingPolicy {
  /** Cloud routing is denied unless the user explicitly enables it for this request. */
  allowCloud: boolean;
  privateData?: boolean;
  preferredModelId?: string;
  task?: TaskKind;
}

export interface RoutingRequirements { vision?: boolean }

export interface ModelSelection {
  provider: LLMProvider;
  model: RoutableModel;
}

export class ModelRouter {
  private readonly providers = new Map<string, LLMProvider>();
  constructor(private readonly models: RoutableModel[]) {}

  register(provider: LLMProvider): this {
    this.providers.set(provider.name, provider);
    return this;
  }

  select(policy: RoutingPolicy, requirements: RoutingRequirements = {}): ModelSelection {
    const eligible = this.models
      .filter(model => this.providers.has(model.provider))
      .filter(model => {
        const provider = this.providers.get(model.provider)!;
        const local = model.local && isProviderEndpointLocal(model.provider, provider.config.baseUrl);
        return (!policy.privateData || local) && (local || policy.allowCloud);
      })
      .filter(model => !policy.task || !model.tasks || model.tasks.includes(policy.task))
      .filter(model => !policy.task || policy.task !== "vision" || model.capabilities.vision)
      .filter(model => !requirements.vision || (model.capabilities.vision && this.providers.get(model.provider)!.supportsVision(model.id)))
      .filter(model => {
        if (policy.task !== "private") return true;
        const provider = this.providers.get(model.provider)!;
        return model.local && isProviderEndpointLocal(model.provider, provider.config.baseUrl);
      });

    let selected = policy.preferredModelId
      ? eligible.find(model => model.id === policy.preferredModelId || `${model.provider}:${model.id}` === policy.preferredModelId)
      : [...eligible].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0];
    if (!selected && policy.preferredModelId && !policy.privateData && policy.task !== "private") {
      // An explicitly selected model is the user's authorization for that provider,
      // including cloud. Private policies still require a verified local model.
      const preferred = this.models.find(model =>
        this.providers.has(model.provider) &&
        (model.id === policy.preferredModelId || `${model.provider}:${model.id}` === policy.preferredModelId));
      if (preferred && (!policy.task || !preferred.tasks || preferred.tasks.includes(policy.task)) &&
          (!requirements.vision || (preferred.capabilities.vision && this.providers.get(preferred.provider)!.supportsVision(preferred.id)))) {
        selected = preferred;
      }
    }
    if (!selected) {
      if (requirements.vision) throw new Error("No eligible vision-capable model is configured under the current data policy");
      const reason = policy.privateData || policy.task === "private" ? "No eligible local model is configured for private data" : "No eligible model is configured; cloud models require explicit permission";
      throw new Error(reason);
    }
    return { provider: this.providers.get(selected.provider)!, model: selected };
  }

  async chat(request: Omit<ChatRequest, "model">, policy: RoutingPolicy) {
    const selection = this.select(policy, { vision: request.messages.some(message => message.images?.length) });
    this.validateSelection(request, selection);
    const context = compactTextContext(request.messages, { contextWindow: selection.model.capabilities.contextWindow });
    return { selection, response: await selection.provider.chat({ ...request, messages: context.messages, model: selection.model.id }) };
  }

  async *stream(request: Omit<ChatRequest, "model">, policy: RoutingPolicy): AsyncGenerator<{ selection: ModelSelection; chunk: ChatChunk }> {
    const selection = this.select(policy, { vision: request.messages.some(message => message.images?.length) });
    this.validateSelection(request, selection);
    const context = compactTextContext(request.messages, { contextWindow: selection.model.capabilities.contextWindow });
    if (!selection.model.capabilities.streaming) {
      const response = await selection.provider.chat({ ...request, messages: context.messages, model: selection.model.id });
      if (response.content) yield { selection, chunk: { type: "text", text: response.content } };
      for (let index = 0; index < response.toolCalls.length; index++) {
        const call = response.toolCalls[index]!;
        yield { selection, chunk: { type: "tool-call-delta", index, id: call.id, name: call.name, argumentsDelta: JSON.stringify(call.arguments) } };
      }
      yield { selection, chunk: { type: "done", stopReason: response.stopReason } };
      return;
    }
    for await (const chunk of selection.provider.stream({ ...request, messages: context.messages, model: selection.model.id })) yield { selection, chunk };
  }

  private validateSelection(request: Omit<ChatRequest, "model">, selection: ModelSelection): void {
    if (request.tools?.length && (!selection.model.capabilities.tools || !selection.provider.supportsTools(selection.model.id))) throw new Error(`Model ${selection.model.id} does not support tool calling`);
    if (request.messages.some(message => message.images?.length) && (!selection.model.capabilities.vision || !selection.provider.supportsVision(selection.model.id))) throw new Error(`Model ${selection.model.id} does not support vision`);
  }
}
