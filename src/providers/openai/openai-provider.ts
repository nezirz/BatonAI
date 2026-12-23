import { BaseProvider, jsonObject, readSse } from "../base/provider.js";
import type { ChatChunk, ChatMessage, ChatRequest, ChatResponse, ModelCapabilities, ProviderConfig } from "../base/types.js";

type OpenAIOptions = ProviderConfig & { baseUrl?: string };

export class OpenAIProvider extends BaseProvider {
  readonly name: string;
  constructor(config: OpenAIOptions = {}, name = "openai") { super(config); this.name = name; }
  capabilities(): ModelCapabilities { return { contextWindow: undefined, vision: true, tools: true, streaming: true }; }
  supportsTools(): boolean { return true; }
  supportsVision(): boolean { return true; }

  async listModels(): Promise<string[]> {
    const base = (this.config.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const response = await this.fetch(`${base}/models`, { method: "GET", headers: this.headers() });
    const raw = await response.json() as Record<string, any>;
    return Array.isArray(raw.data) ? raw.data.map((model: any) => model.id).filter((id: unknown): id is string => typeof id === "string") : [];
  }

  private endpoint(): string {
    const base = (this.config.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    return `${base}/chat/completions`;
  }
  private headers(): Record<string, string> {
    return { "content-type": "application/json", ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}), ...this.config.headers };
  }
  private body(request: ChatRequest, stream: boolean): Record<string, unknown> {
    return {
      model: request.model,
      messages: request.messages.map(openAIMessage),
      ...(request.tools?.length ? { tools: request.tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })) } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {})
    };
  }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const response = await this.fetch(this.endpoint(), { method: "POST", headers: this.headers(), body: JSON.stringify(this.body(request, false)), signal: request.signal });
    const raw = await response.json() as Record<string, any>;
    const choice = raw.choices?.[0];
    const msg = choice?.message ?? {};
    return { id: raw.id, model: raw.model ?? request.model, content: typeof msg.content === "string" ? msg.content : "", toolCalls: (msg.tool_calls ?? []).map((call: any) => ({ id: call.id, name: call.function?.name, arguments: jsonObject(call.function?.arguments) })), stopReason: choice?.finish_reason, usage: { inputTokens: raw.usage?.prompt_tokens, outputTokens: raw.usage?.completion_tokens } };
  }
  async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
    const response = await this.fetch(this.endpoint(), { method: "POST", headers: this.headers(), body: JSON.stringify(this.body(request, true)), signal: request.signal });
    let stopReason: string | undefined;
    for await (const data of readSse(response)) {
      if (data === "[DONE]") { yield { type: "done", stopReason }; continue; }
      const raw = JSON.parse(data) as Record<string, any>;
      const choice = raw.choices?.[0];
      const delta = choice?.delta;
      if (typeof delta?.content === "string" && delta.content) yield { type: "text", text: delta.content };
      for (const call of delta?.tool_calls ?? []) yield { type: "tool-call-delta", index: call.index ?? 0, id: call.id, name: call.function?.name, argumentsDelta: call.function?.arguments };
      if (choice?.finish_reason) stopReason = choice.finish_reason;
      if (raw.usage) yield { type: "usage", inputTokens: raw.usage.prompt_tokens, outputTokens: raw.usage.completion_tokens };
    }
  }
}

export class OpenAICompatibleProvider extends OpenAIProvider {
  constructor(config: ProviderConfig) { super(config, "compatible"); }
}

function openAIMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === "tool") return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  if (message.role === "assistant" && message.toolCalls?.length) return { role: "assistant", content: message.content || null, tool_calls: message.toolCalls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) };
  const content = message.images?.length ? [
    ...(message.content ? [{ type: "text", text: message.content }] : []),
    ...message.images.map(image => ({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } }))
  ] : message.content;
  return { role: message.role, content };
}
