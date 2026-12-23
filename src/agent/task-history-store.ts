import { randomUUID } from "node:crypto";
import type { ChatMessage, ProviderKind, TaskKind } from "../providers/base/types.js";
import type { ModelCatalogStore, StoredAgentRun, StoredPermissionEffect, StoredToolPermissionEvent } from "../models/catalog-store.js";

export interface StartAgentRunOptions {
  task?: TaskKind;
  privateData?: boolean;
  allowCloud?: boolean;
}

export interface AgentRunHistory {
  run: StoredAgentRun;
  messages: ChatMessage[];
  permissionEvents: StoredToolPermissionEvent[];
}

/** Task history and durable per-tool permission rules over the shared SQLite database. */
export class TaskHistoryStore {
  constructor(private readonly database: ModelCatalogStore) {}

  start(options: StartAgentRunOptions, messages: ChatMessage[]): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.database.createAgentRun({
      id, taskKind: options.task, privateData: options.privateData === true,
      cloudAllowed: options.allowCloud === true, status: "running", createdAt: now, updatedAt: now
    }, messages);
    return id;
  }

  appendMessage(runId: string, message: ChatMessage): void { this.database.appendAgentMessage(runId, message); }
  recordModel(runId: string, provider: ProviderKind, modelId: string): void { this.database.updateAgentRunModel(runId, provider, modelId); }
  recordPermission(runId: string, toolName: string, allowed: boolean): void { this.database.recordToolPermission(runId, toolName, allowed); }
  complete(runId: string): void { this.database.finishAgentRun(runId, "completed"); }
  fail(runId: string, error: string): void { this.database.finishAgentRun(runId, "failed", error.slice(0, 2000)); }
  cancel(runId: string, reason = "Run cancelled by user"): void { this.database.finishAgentRun(runId, "cancelled", reason.slice(0, 2000)); }
  recoverInterruptedRuns(): number { return this.database.cancelInterruptedAgentRuns("Sidecar stopped before the task completed"); }

  get(runId: string): AgentRunHistory | undefined {
    const run = this.database.getAgentRun(runId);
    return run ? { run, messages: this.database.listAgentMessages(runId), permissionEvents: this.database.listToolPermissionEvents(runId) } : undefined;
  }

  list(limit = 50, offset = 0): StoredAgentRun[] {
    return this.database.listAgentRuns(clampInteger(limit, 1, 100), clampInteger(offset, 0, 1_000_000));
  }

  delete(runId: string): void { this.database.removeAgentRun(runId); }
  setPermissionRule(toolName: string, effect: StoredPermissionEffect): void {
    if (!toolName.trim() || toolName.length > 200) throw new Error("Tool name must contain 1 to 200 characters");
    this.database.setToolPermissionRule(toolName, effect);
  }
  permissionRule(toolName: string): StoredPermissionEffect | undefined { return this.database.getToolPermissionRule(toolName); }
  permissionRules() { return this.database.listToolPermissionRules(); }
  removePermissionRule(toolName: string): void { this.database.removeToolPermissionRule(toolName); }
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.max(minimum, Math.min(maximum, Math.floor(value)));
}
