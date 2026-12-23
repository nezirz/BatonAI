export interface AgentTool<Input = Record<string, unknown>> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  prepare?(input: Input, signal?: AbortSignal): Promise<Record<string, unknown>>;
  execute(input: Input, signal?: AbortSignal): Promise<unknown>;
}

export interface AgentToolImageResult {
  type: "agent-image-result";
  mediaType: string;
  data: string;
  caption: string;
}

export function isAgentToolImageResult(value: unknown): value is AgentToolImageResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<AgentToolImageResult>;
  return candidate.type === "agent-image-result" && typeof candidate.mediaType === "string" && typeof candidate.data === "string" && typeof candidate.caption === "string";
}

export type ToolPermission = (toolName: string, input: Record<string, unknown>) => Promise<boolean>;

export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();
  register(tool: AgentTool): this {
    if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
    return this;
  }
  definitions() { return [...this.tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema })); }
  async execute(name: string, input: Record<string, unknown>, authorize: ToolPermission, signal?: AbortSignal): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    throwIfAborted(signal);
    const prepared = await tool.prepare?.(input, signal);
    throwIfAborted(signal);
    if (!await authorize(name, { ...input, ...prepared })) throw new Error(`Permission denied for tool: ${name}`);
    throwIfAborted(signal);
    return tool.execute(input, signal);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Agent run cancelled");
}
