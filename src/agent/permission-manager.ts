import type { ToolPermission } from "./tool-registry.js";
import type { TaskHistoryStore } from "./task-history-store.js";

export interface PermissionPromptDecision {
  allowed: boolean;
  /** Persist an explicit decision for this exact tool name. Omit for one-call approval. */
  remember?: "allow" | "deny" | "ask";
}

export type PermissionPrompt = (toolName: string, input: Record<string, unknown>) => Promise<PermissionPromptDecision>;

/** Applies durable allow/deny rules and asks the UI only when the rule is `ask` or absent. */
export class PermissionManager {
  constructor(private readonly history: TaskHistoryStore, private readonly prompt: PermissionPrompt) {}

  readonly authorize: ToolPermission = async (toolName, input) => {
    const rule = this.history.permissionRule(toolName);
    const once = toolName === "desktop_terminal_run";
    if (!once && rule === "allow") return true;
    if (rule === "deny") return false;

    const decision = await this.prompt(toolName, input);
    if (decision.remember === "allow" && !decision.allowed) throw new Error("Cannot save an allow rule for a denied tool call");
    if (decision.remember === "deny" && decision.allowed) throw new Error("Cannot save a deny rule for an allowed tool call");
    if (decision.remember && !(once && decision.remember === "allow")) this.history.setPermissionRule(toolName, decision.remember);
    return decision.allowed;
  };
}
