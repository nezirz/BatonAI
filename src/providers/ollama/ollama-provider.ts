import { BaseProvider } from "../base/provider.js";
import type { ChatChunk, ChatMessage, ChatRequest, ChatResponse, DiscoveredModel, ModelCapabilities, ProviderConfig } from "../base/types.js";

export class OllamaProvider extends BaseProvider {
  readonly name = "ollama";
  constructor(config: ProviderConfig = {}) { super({ baseUrl: "http://127.0.0.1:11434", ...config }); }
  capabilities(model = ""): ModelCapabilities { return { contextWindow: undefined, vision: /vision|llava|bakllava|moondream|qwen\d*-vl/i.test(model), tools: true, streaming: true }; }
  supportsTools(): boolean { return true; }
  supportsVision(): boolean { return true; }
  async listModels(): Promise<string[]> {
    return (await this.discoverModels()).map(model => model.id);
  }
  async discoverModels(): Promise<DiscoveredModel[]> {
    const response = await this.fetch(`${this.config.baseUrl!.replace(/\/+$/, "")}/api/tags`, { method: "GET", headers: this.config.headers });
    const raw = await response.json() as { models?: unknown };
    if (!Array.isArray(raw.models)) return [];
    return raw.models.flatMap((value): DiscoveredModel[] => {
      if (!value || typeof value !== "object") return [];
      const model = value as { name?: unknown; capabilities?: unknown; details?: { context_length?: unknown } };
      if (typeof model.name !== "string") return [];
      const advertised = new Set(Array.isArray(model.capabilities) ? model.capabilities.filter((capability): capability is string => typeof capability === "string") : []);
      const contextWindow = model.details?.context_length;
      return [{
        id: model.name,
        capabilities: {
          vision: advertised.has("vision"),
          tools: advertised.has("tools"),
          streaming: true,
          ...(typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {})
        }
      }];
    });
  }
  private endpoint(): string { return `${this.config.baseUrl!.replace(/\/+$/, "")}/api/chat`; }
  private body(request: ChatRequest, stream: boolean): Record<string, unknown> {
    return { model: request.model, messages: request.messages.map(ollamaMessage), stream, ...(request.reasoning === "disabled" ? { think: false } : {}), ...(request.tools?.length ? { tools: request.tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })) } : {}), options: { ...(request.temperature !== undefined ? { temperature: request.temperature } : {}) }, ...(request.maxTokens ? { options: { num_predict: request.maxTokens, ...(request.temperature !== undefined ? { temperature: request.temperature } : {}) } } : {}) };
  }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const response = await this.fetch(this.endpoint(), { method: "POST", headers: { "content-type": "application/json", ...this.config.headers }, body: JSON.stringify(this.body(request, false)), signal: request.signal });
    const raw = await response.json() as Record<string, any>;
    return { model: raw.model ?? request.model, content: raw.message?.content ?? "", toolCalls: (raw.message?.tool_calls ?? []).map((call: any, i: number) => ({ id: call.id ?? `ollama-${i}`, name: call.function?.name, arguments: call.function?.arguments ?? {} })), stopReason: raw.done_reason, usage: { inputTokens: raw.prompt_eval_count, outputTokens: raw.eval_count } };
  }
  async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
    const response = await this.fetch(this.endpoint(), { method: "POST", headers: { "content-type": "application/json", ...this.config.headers }, body: JSON.stringify(this.body(request, true)), signal: request.signal });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Ollama returned an empty streaming response");
    const decoder = new TextDecoder(); let buffer = "";
    let toolIndex = 0;
    let completed = false;
    function* parseLine(line: string): Generator<ChatChunk> {
      if (!line.trim()) return;
      const raw = JSON.parse(line) as Record<string, any>;
      if (raw.error) throw new Error(`Ollama stream failed: ${raw.error}`);
      if (raw.message?.content) yield { type: "text", text: raw.message.content };
      for (const call of raw.message?.tool_calls ?? []) {
        const index = toolIndex++;
        yield { type: "tool-call-delta", index, id: call.id ?? `ollama-${index}`, name: call.function?.name, argumentsDelta: JSON.stringify(call.function?.arguments ?? {}) };
      }
      if (raw.done) {
        completed = true;
        yield { type: "usage", inputTokens: raw.prompt_eval_count, outputTokens: raw.eval_count };
        yield { type: "done", stopReason: raw.done_reason };
      }
    }
    try {
      while (!completed) {
        const { value, done } = await reader.read(); if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n"); buffer = lines.pop() ?? "";
        for (const line of lines) {
          yield* parseLine(line);
          if (completed) break;
        }
      }
      if (!completed) yield* parseLine(buffer + decoder.decode());
      if (!completed) throw new Error("Ollama stream ended before the response was complete");
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  }
}

function ollamaMessage(message: ChatMessage): Record<string, unknown> {
  return { role: message.role === "tool" ? "tool" : message.role, content: message.content, ...(message.images?.length ? { images: message.images.map(i => i.data) } : {}), ...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map(call => ({ function: { name: call.name, arguments: call.arguments } })) } : {}) };
}
