export type ProviderKind = "ollama" | "anthropic" | "openai" | "compatible";
export type TaskKind = "general" | "simple" | "vision" | "coding" | "planning" | "private";

export interface ImageContent {
  mediaType: string;
  /** Base64 encoded image data. */
  data: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: ImageContent[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  /** Ask providers with a separate reasoning channel to omit it for this request. */
  reasoning?: "default" | "disabled";
  /** Passed to the model where supported; the agent owns actual tool execution. */
  metadata?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ChatResponse {
  id?: string;
  model: string;
  content: string;
  toolCalls: ToolCall[];
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export type ChatChunk =
  | { type: "text"; text: string }
  | { type: "tool-call-delta"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "usage"; inputTokens?: number; outputTokens?: number }
  | { type: "done"; stopReason?: string };

export interface ModelCapabilities {
  contextWindow?: number;
  vision: boolean;
  tools: boolean;
  streaming: boolean;
}

export interface ModelDescriptor {
  id: string;
  provider: ProviderKind;
  displayName?: string;
  capabilities: ModelCapabilities;
}

export interface DiscoveredModel {
  id: string;
  capabilities: Partial<ModelCapabilities>;
}

export interface ProviderConfig {
  /** Secret is supplied at runtime; do not persist it in this config. */
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}
