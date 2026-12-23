import type { ModelManagerSnapshot, ManagedProviderConfig, ModelConnectionState } from "../models/model-manager.js";
import type { ModelSmokeCheckResult } from "../models/model-management-service.js";
import type { RoutableModel } from "../router/model-router.js";
import type { ProviderKind } from "../providers/base/types.js";
import type { AgentExecutionRequest, AgentExecutionResult } from "../agent/agent-application-service.js";
import type { AgentRunHistory } from "../agent/task-history-store.js";
import type { StoredAgentRun, StoredPermissionEffect } from "../models/catalog-store.js";
import type { AgentStreamEvent } from "../agent/agent-engine.js";

export interface ManagementRpcMethods {
  "snapshot.get": { params: undefined; result: ModelManagerSnapshot<RoutableModel> };
  "provider.list": { params: undefined; result: ManagedProviderConfig[] };
  "provider.save": { params: ManagedProviderConfig; result: null };
  "provider.remove": { params: { provider: ProviderKind }; result: null };
  "provider.check": { params: { provider: ProviderKind }; result: ModelConnectionState };
  "credential.save": { params: { provider: ProviderKind; value: string }; result: null };
  "credential.remove": { params: { provider: ProviderKind }; result: null };
  "model.save": { params: RoutableModel; result: null };
  "model.remove": { params: { provider: ProviderKind; id: string }; result: null };
  "model.check": { params: { provider: ProviderKind; id: string }; result: ModelSmokeCheckResult };
  "agent.run": { params: AgentExecutionRequest; result: AgentExecutionResult };
  "agent.stream": { params: AgentExecutionRequest; result: AgentExecutionResult };
  "task.list": { params: { limit?: number; offset?: number }; result: StoredAgentRun[] };
  "task.get": { params: { id: string }; result: AgentRunHistory | null };
  "task.delete": { params: { id: string }; result: null };
  "permission.rules": { params: undefined; result: Array<{ toolName: string; effect: StoredPermissionEffect; updatedAt: string }> };
  "permission.rule.set": { params: { toolName: string; effect: StoredPermissionEffect }; result: null };
  "permission.rule.remove": { params: { toolName: string }; result: null };
  "voice.transcribe": { params: { audioBase64: string }; result: string };
  "voice.suggest": { params: { transcript: string; preferredModelId?: string }; result: { suggestion: string; question: string } };
}

export interface ManagementStreamEvent { id: string; event: AgentStreamEvent }

export type ManagementRpcMethod = keyof ManagementRpcMethods;
export type ManagementRpcRequest = { [M in ManagementRpcMethod]: { id: string; method: M; params?: ManagementRpcMethods[M]["params"] } }[ManagementRpcMethod];
export type ManagementRpcResponse = { id: string; ok: true; result: unknown } | { id?: string; ok: false; error: string; code: string };

export const PROVIDER_KINDS: ProviderKind[] = ["ollama", "anthropic", "openai", "compatible"];
export function isProviderKind(value: unknown): value is ProviderKind { return typeof value === "string" && PROVIDER_KINDS.includes(value as ProviderKind); }
