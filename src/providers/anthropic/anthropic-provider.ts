import { BaseProvider, readSse } from "../base/provider.js";
import type { ChatChunk, ChatMessage, ChatRequest, ChatResponse, ModelCapabilities, ProviderConfig } from "../base/types.js";

export class AnthropicProvider extends BaseProvider {
  readonly name = "anthropic";
  constructor(config: ProviderConfig = {}) { super({ baseUrl: "https://api.anthropic.com/v1", ...config }); }
  capabilities(): ModelCapabilities { return { contextWindow: undefined, vision: true, tools: true, streaming: true }; }
  supportsTools(): boolean { return true; }
  supportsVision(): boolean { return true; }
  async listModels(): Promise<string[]> {
    const response = await this.fetch(`${this.config.baseUrl!.replace(/\/$/, "")}/models?limit=100`, { method: "GET", headers: this.headers() });
    const raw = await response.json() as Record<string, any>;
    return Array.isArray(raw.data) ? raw.data.map((model: any) => model.id).filter((id: unknown): id is string => typeof id === "string") : [];
  }
  private headers(): Record<string, string> { return { "content-type": "application/json", "anthropic-version": "2023-06-01", ...(this.config.apiKey ? { "x-api-key": this.config.apiKey } : {}), ...this.config.headers }; }
  private body(request: ChatRequest, stream: boolean): Record<string, unknown> {
    const system = request.messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
    return { model: request.model, max_tokens: request.maxTokens ?? 1024, messages: request.messages.filter(m => m.role !== "system").map(anthropicMessage), ...(system ? { system } : {}), ...(request.tools?.length ? { tools: request.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) } : {}), ...(request.temperature !== undefined ? { temperature: request.temperature } : {}), stream };
  }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const response = await this.fetch(`${this.config.baseUrl!.replace(/\/$/, "")}/messages`, { method: "POST", headers: this.headers(), body: JSON.stringify(this.body(request, false)), signal: request.signal });
    const raw = await response.json() as Record<string, any>;
    const content = (raw.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    const toolCalls = (raw.content ?? []).filter((b: any) => b.type === "tool_use").map((b: any) => ({ id: b.id, name: b.name, arguments: b.input ?? {} }));
    return { id: raw.id, model: raw.model ?? request.model, content, toolCalls, stopReason: raw.stop_reason, usage: { inputTokens: raw.usage?.input_tokens, outputTokens: raw.usage?.output_tokens } };
  }
  async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
    const response = await this.fetch(`${this.config.baseUrl!.replace(/\/$/, "")}/messages`, { method: "POST", headers: this.headers(), body: JSON.stringify(this.body(request, true)), signal: request.signal });
    let stopReason: string | undefined;
    for await (const data of readSse(response)) {
      const event = JSON.parse(data) as Record<string, any>;
      if (event.type === "content_block_delta") {
        const delta = event.delta;
        if (delta?.type === "text_delta") yield { type: "text", text: delta.text };
        if (delta?.type === "input_json_delta") yield { type: "tool-call-delta", index: event.index, argumentsDelta: delta.partial_json };
      } else if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        yield { type: "tool-call-delta", index: event.index, id: event.content_block.id, name: event.content_block.name };
      } else if (event.type === "message_delta") {
        stopReason = event.delta?.stop_reason;
        if (event.usage) yield { type: "usage", outputTokens: event.usage.output_tokens };
      } else if (event.type === "message_start" && event.message?.usage) {
        yield { type: "usage", inputTokens: event.message.usage.input_tokens };
      } else if (event.type === "message_stop") yield { type: "done", stopReason };
    }
  }
}

function anthropicMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === "tool") return { role: "user", content: [{ type: "tool_result", tool_use_id: message.toolCallId, content: message.content }] };
  if (message.role === "assistant" && message.toolCalls?.length) return { role: "assistant", content: [...(message.content ? [{ type: "text", text: message.content }] : []), ...message.toolCalls.map(call => ({ type: "tool_use", id: call.id, name: call.name, input: call.arguments }))] };
  const content = message.images?.length ? [...(message.content ? [{ type: "text", text: message.content }] : []), ...message.images.map(image => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }))] : message.content;
  return { role: message.role, content };
}
