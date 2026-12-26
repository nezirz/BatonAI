import type { ChatMessage, ChatResponse, ChatChunk, TaskKind } from "../providers/base/types.js";
import type { ModelRouter, ModelSelection, RoutingPolicy } from "../router/model-router.js";
import { compactImageContext } from "../providers/base/image-context.js";
import { isAgentToolImageResult, type ToolPermission, type ToolRegistry } from "./tool-registry.js";
import type { TaskHistoryStore } from "./task-history-store.js";

export interface AgentRunOptions {
  messages: ChatMessage[];
  task?: TaskKind;
  privateData?: boolean;
  allowCloud?: boolean;
  preferredModelId?: string;
  maxToolRounds?: number;
  authorizeTool: ToolPermission;
  signal?: AbortSignal;
}

export type AgentProgressPhase = "model" | "prepare" | "approval" | "execute" | "observe" | "verify";
export type AgentStreamEvent = { type: "text"; text: string } | { type: "round"; round: number } | { type: "task"; taskId: string } | { type: "progress"; phase: AgentProgressPhase; round: number; tool?: string };

export class AgentEngine {
  constructor(private readonly router: ModelRouter, private readonly tools: ToolRegistry, private readonly history?: TaskHistoryStore) {}

  run(options: AgentRunOptions) { return this.execute(options); }

  stream(options: AgentRunOptions, onEvent: (event: AgentStreamEvent) => void) { return this.execute(options, onEvent); }

  private async execute(options: AgentRunOptions, onEvent?: (event: AgentStreamEvent) => void) {
    const messages = [...options.messages];
    const policy: RoutingPolicy = { task: options.task, privateData: options.privateData, allowCloud: options.allowCloud === true, preferredModelId: options.preferredModelId };
    const maxRounds = options.maxToolRounds ?? 32;
    const taskId = this.history?.start({ task: options.task, privateData: options.privateData, allowCloud: options.allowCloud }, messages);
    const terminalCommandResults = new Map<string, unknown>();
    let repeatedRounds = 0;
    let automation = false;
    const command = (messages.filter(message => message.role === "user" && !message.name).at(-1)?.content ?? "").trim().replace(/[.!?]+$/, "");
    // An explicit browser/desktop instruction does not need extended reasoning on its first round.
    automation = /^(?:please\s+)?(?:open|launch|click|tap|search|navigate|visit|fill|type|press|scroll|switch|play|read|close)\b/i.test(command)
      && /\b(?:browser|brave|safari|chrome|edge|website|page|tab|window|youtube|terminal|app|button|field|video|song|link)\b|https?:\/\//i.test(command);
    const clickTarget = command.replace(/^(?:please\s+)?(?:click|tap)\b/i, "");
    const singleClickTask = command.length <= 200 && clickTarget !== command && /\b(?:song|video|track)\b/i.test(clickTarget) && !/\b(?:and|or|then|after|before|next|also|until|while|wait|search|type|fill|open|play|run|delete|remove|repeat|twice|double|click|tap|select|press|scroll|close|launch|switch|navigate|each|both|every|all|multiple|plus|followed|times|videos|buttons|links|items|results|songs)\b|[.,;:\n&+/]/i.test(clickTarget);
    let clicks = 0;
    let verificationOnly = false;
    let lastSelection: ModelSelection | undefined;
    try {
      if (taskId) onEvent?.({ type: "task", taskId });
      for (let round = 0; round <= maxRounds; round++) {
        throwIfAborted(options.signal);
        onEvent?.({ type: "progress", phase: verificationOnly ? "verify" : "model", round: round + 1 });
        const contextMessages = compactImageContext(messages).messages;
        const verificationController = verificationOnly ? new AbortController() : undefined;
        const verificationTimer = verificationController ? setTimeout(() => verificationController.abort(new Error("Final verification timed out")), 3000) : undefined;
        const signal = verificationController ? AbortSignal.any([verificationController.signal, ...(options.signal ? [options.signal] : [])]) : options.signal;
        const request = {
          messages: verificationOnly ? [...contextMessages, { role: "system" as const, content: "Verify only the one requested click using the latest observation (screenshot or browser page data). Do not take more actions. Reply in one short English sentence, at most 12 words. Confirm navigation or playback only if the observation provides evidence; otherwise say you could not verify it. No descriptions, recommendations, or follow-up questions." }] : contextMessages,
          ...(verificationOnly ? { maxTokens: 96 } : { tools: this.tools.definitions() }), signal,
          ...(verificationOnly || automation && options.task !== "coding" && options.task !== "planning" ? { reasoning: "disabled" as const } : {})
        };
        let received: { selection: ModelSelection; response: ChatResponse };
        try {
          received = onEvent
            ? await collectAgentResponse(this.router.stream(request, policy), verificationOnly ? () => {} : onEvent)
            : await this.router.chat(request, policy);
          throwIfAborted(signal);
        } catch (error) {
          throwIfAborted(options.signal);
          if (!verificationController?.signal.aborted || !lastSelection) throw error;
          received = { selection: lastSelection, response: { model: lastSelection.model.id, content: "The click was sent, but I could not verify the result.", toolCalls: [], stopReason: "verification_timeout" } };
        } finally {
          clearTimeout(verificationTimer);
        }
        const { selection } = received;
        lastSelection = selection;
        const response = verificationOnly && (received.response.toolCalls.length || ["length", "max_tokens"].includes(received.response.stopReason ?? ""))
          ? { ...received.response, content: "The click was sent, but I could not verify the result.", toolCalls: [] }
          : received.response;
        if (verificationOnly && response.content) onEvent?.({ type: "text", text: response.content });
        if (taskId) this.history?.recordModel(taskId, selection.model.provider, selection.model.id);
        const assistantMessage = { role: "assistant" as const, content: response.content, ...(response.toolCalls.length ? { toolCalls: response.toolCalls } : {}) };
        messages.push(assistantMessage);
        if (taskId) this.history?.appendMessage(taskId, assistantMessage);
        if (!response.toolCalls.length) {
          if (taskId) this.history?.complete(taskId);
          return { response, messages, model: selection.model, ...(taskId ? { taskId } : {}) };
        }
        onEvent?.({ type: "round", round: round + 1 });
        if (round === maxRounds) throw new Error(`Agent exceeded ${maxRounds} tool rounds`);
        const imageMessages: ChatMessage[] = [];
        let onlyRepeatedCommands = true;
        for (const call of response.toolCalls) {
          throwIfAborted(options.signal);
          if (call.name.startsWith("desktop_") || call.name.startsWith("browser_")) automation = true;
          let result: unknown;
          const terminalCommand = call.name === "desktop_terminal_run" && typeof call.arguments.command === "string" ? call.arguments.command.trim() : undefined;
          if (terminalCommand !== undefined && terminalCommandResults.has(terminalCommand)) {
            result = { duplicateSuppressed: true, previousResult: terminalCommandResults.get(terminalCommand), message: "Already attempted. Do not retry." };
          } else {
            onlyRepeatedCommands = false;
            onEvent?.({ type: "progress", phase: "prepare", round: round + 1, tool: call.name });
            const authorize: ToolPermission = async (toolName, input) => {
              onEvent?.({ type: "progress", phase: "approval", round: round + 1, tool: toolName });
              try {
                const allowed = await options.authorizeTool(toolName, input);
                if (taskId) this.history?.recordPermission(taskId, toolName, allowed);
                if (allowed) onEvent?.({ type: "progress", phase: "execute", round: round + 1, tool: toolName });
                return allowed;
              } catch (error) {
                if (taskId) this.history?.recordPermission(taskId, toolName, false);
                throw error;
              }
            };
            try { result = await this.tools.execute(call.name, call.arguments, authorize, options.signal); }
            catch (error) { result = { error: error instanceof Error ? error.message : String(error) }; }
            if (terminalCommand !== undefined) terminalCommandResults.set(terminalCommand, result);
          }
          onEvent?.({ type: "progress", phase: "observe", round: round + 1, tool: call.name });
          const imageResult = isAgentToolImageResult(result) ? result : undefined;
          if (["desktop_click_at", "desktop_click", "desktop_browser_click", "browser_click"].includes(call.name)) {
            if (!(result && typeof result === "object" && "error" in result)) clicks++;
            verificationOnly = false;
          } else if (singleClickTask && clicks === 1 && (call.name === "desktop_screenshot" && imageResult || call.name === "desktop_browser_read" && result && typeof result === "object" && !("error" in result) && "url" in result && typeof result.url === "string")) verificationOnly = true;
          else if (!["desktop_read", "desktop_browser_read", "desktop_screenshot", "browser_read"].includes(call.name)) verificationOnly = false;
          const toolMessage = { role: "tool" as const, toolCallId: call.id, name: call.name, content: imageResult?.caption ?? serializeToolResult(result) };
          messages.push(toolMessage);
          if (taskId) this.history?.appendMessage(taskId, toolMessage);
          if (imageResult) {
            const imageMessage = { role: "user" as const, name: call.name, content: imageResult.caption, images: [{ mediaType: imageResult.mediaType, data: imageResult.data }] };
            imageMessages.push(imageMessage);
          }
        }
        repeatedRounds = onlyRepeatedCommands ? repeatedRounds + 1 : 0;
        if (repeatedRounds >= 2) {
          const content = "I stopped a repeated Terminal request. Check the first result.";
          const final = { model: selection.model.id, content, toolCalls: [] };
          const message = { role: "assistant" as const, content };
          messages.push(message);
          if (taskId) {
            this.history?.appendMessage(taskId, message);
            this.history?.complete(taskId);
          }
          onEvent?.({ type: "text", text: content });
          return { response: final, messages, model: selection.model, taskId };
        }
        for (const imageMessage of imageMessages) {
          messages.push(imageMessage);
          if (taskId) this.history?.appendMessage(taskId, imageMessage);
        }
      }
      throw new Error("Agent stopped unexpectedly");
    } catch (error) {
      const lastAssistant = messages.map(message => message.role).lastIndexOf("assistant");
      const answeredCalls = new Set(messages.slice(lastAssistant + 1).filter(message => message.role === "tool").map(message => message.toolCallId));
      for (const call of messages[lastAssistant]?.toolCalls ?? []) {
        if (answeredCalls.has(call.id)) continue;
        const message: ChatMessage = { role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify({ error: "Task interrupted before this tool call was executed. Inspect current state before continuing." }) };
        messages.push(message);
        if (taskId) this.history?.appendMessage(taskId, message);
      }
      if (taskId) {
        const reason = error instanceof Error ? error.message : String(error);
        if (options.signal?.aborted) this.history?.cancel(taskId, reason);
        else this.history?.fail(taskId, reason);
      }
      throw error;
    }
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Agent run cancelled");
}

async function collectAgentResponse(
  stream: AsyncIterable<{ selection: ModelSelection; chunk: ChatChunk }>,
  onEvent: (event: AgentStreamEvent) => void
) {
  let selection: ModelSelection | undefined;
  let content = "";
  let stopReason: string | undefined;
  const toolParts = new Map<number, { id: string; name: string; arguments: string }>();
  for await (const item of stream) {
    selection = item.selection;
    const chunk = item.chunk;
    if (chunk.type === "text") { content += chunk.text; onEvent({ type: "text", text: chunk.text }); }
    else if (chunk.type === "done") stopReason = chunk.stopReason;
    else if (chunk.type === "tool-call-delta") {
      const part = toolParts.get(chunk.index) ?? { id: "", name: "", arguments: "" };
      if (chunk.id) part.id = chunk.id;
      if (chunk.name) part.name += chunk.name;
      if (chunk.argumentsDelta) part.arguments += chunk.argumentsDelta;
      toolParts.set(chunk.index, part);
    }
  }
  if (!selection) throw new Error("Provider stream ended without a response");
  const toolCalls = [...toolParts.entries()].sort(([a], [b]) => a - b).map(([index, part]) => {
    let args: Record<string, unknown> = {};
    try { const parsed: unknown = JSON.parse(part.arguments || "{}"); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>; }
    catch { throw new Error(`Provider returned invalid arguments for tool call ${index}`); }
    if (!part.name) throw new Error(`Provider omitted the name for tool call ${index}`);
    return { id: part.id || `stream-tool-${index}`, name: part.name, arguments: args };
  });
  const response: ChatResponse = { model: selection.model.id, content, toolCalls, ...(stopReason ? { stopReason } : {}) };
  return { selection, response };
}

function serializeToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  try { return JSON.stringify(result) ?? String(result); }
  catch { return String(result); }
}
