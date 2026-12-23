import type { ChatChunk, ChatRequest, ChatResponse, ModelCapabilities, ProviderConfig } from "./types.js";

export interface LLMProvider {
  readonly name: string;
  readonly config: ProviderConfig;
  chat(request: ChatRequest): Promise<ChatResponse>;
  stream(request: ChatRequest): AsyncIterable<ChatChunk>;
  supportsTools(model?: string): boolean;
  supportsVision(model?: string): boolean;
  capabilities(model?: string): ModelCapabilities;
}

export abstract class BaseProvider implements LLMProvider {
  abstract readonly name: string;
  constructor(readonly config: ProviderConfig = {}) {}
  abstract chat(request: ChatRequest): Promise<ChatResponse>;
  abstract stream(request: ChatRequest): AsyncIterable<ChatChunk>;
  abstract supportsTools(model?: string): boolean;
  abstract supportsVision(model?: string): boolean;
  abstract capabilities(model?: string): ModelCapabilities;

  protected async fetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("Provider request timed out")), this.config.timeoutMs ?? 120_000);
    const signal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    try {
      const response = await fetch(url, { ...init, signal });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`${this.name} request failed (${response.status}): ${body.slice(0, 1000)}`);
      }
      return response;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export async function* readSse(response: Response): AsyncGenerator<string> {
  if (!response.body) throw new Error("Provider returned an empty streaming response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data) yield data;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const data = buffer.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (data) yield data;
    }
  } finally {
    reader.releaseLock();
  }
}

export function jsonObject(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
