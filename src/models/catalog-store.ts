import Database from "better-sqlite3";
import type { ChatMessage, TaskKind, ProviderKind } from "../providers/base/types.js";
import type { ManagedProviderConfig } from "./model-manager.js";
import type { RoutableModel } from "../router/model-router.js";

export type AgentRunStatus = "running" | "completed" | "failed" | "cancelled";
export type StoredPermissionEffect = "allow" | "deny" | "ask";

export interface StoredAgentRun {
  id: string;
  taskKind?: TaskKind;
  privateData: boolean;
  cloudAllowed: boolean;
  status: AgentRunStatus;
  provider?: ProviderKind;
  modelId?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredToolPermissionEvent {
  toolName: string;
  allowed: boolean;
  createdAt: string;
}

interface StoredAgentRunRow {
  id: string;
  task_kind: TaskKind | null;
  private_data: number;
  cloud_allowed: number;
  status: AgentRunStatus;
  provider: ProviderKind | null;
  model_id: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  cancelled: number;
}

interface StoredModelRow {
  id: string;
  provider: ProviderKind;
  display_name: string | null;
  context_window: number | null;
  vision: number;
  tools: number;
  streaming: number;
  local: number;
  tasks_json: string | null;
  priority: number;
}

/** SQLite persistence for non-secret provider settings and the reviewed model catalog. */
export class ModelCatalogStore {
  private readonly db: Database.Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  private migrate() {
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version > 3) throw new Error(`BatonAI database schema ${version} is newer than this app supports`);
    if (version < 1) {
      const migration = this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE provider_settings (
            kind TEXT PRIMARY KEY CHECK (kind IN ('ollama', 'anthropic', 'openai', 'compatible')),
            base_url TEXT,
            credential_key TEXT
          );
          CREATE TABLE model_catalog (
            id TEXT NOT NULL,
            provider TEXT NOT NULL REFERENCES provider_settings(kind) ON DELETE CASCADE,
            display_name TEXT,
            context_window INTEGER,
            supports_vision INTEGER NOT NULL DEFAULT 0,
            supports_tools INTEGER NOT NULL DEFAULT 0,
            supports_streaming INTEGER NOT NULL DEFAULT 1,
            is_local INTEGER NOT NULL DEFAULT 0,
            tasks_json TEXT,
            priority INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (provider, id)
          );
          PRAGMA user_version = 1;
        `);
      });
      migration();
    }
    if (version < 2) {
      const migration = this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE agent_runs (
            id TEXT PRIMARY KEY,
            task_kind TEXT,
            private_data INTEGER NOT NULL DEFAULT 0,
            cloud_allowed INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
            provider TEXT,
            model_id TEXT,
            error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX agent_runs_created_at_idx ON agent_runs(created_at DESC);
          CREATE TABLE agent_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
            sequence INTEGER NOT NULL,
            message_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(run_id, sequence)
          );
          CREATE TABLE tool_permission_rules (
            tool_name TEXT PRIMARY KEY,
            effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny', 'ask')),
            updated_at TEXT NOT NULL
          );
          CREATE TABLE tool_permission_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
            tool_name TEXT NOT NULL,
            allowed INTEGER NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX tool_permission_events_run_idx ON tool_permission_events(run_id, id);
          PRAGMA user_version = 2;
        `);
      });
      migration();
    }
    if (version < 3) {
      const migration = this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE agent_run_cancellations (
            run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
            reason TEXT NOT NULL,
            cancelled_at TEXT NOT NULL
          );
          PRAGMA user_version = 3;
        `);
      });
      migration();
    }
  }

  listProviders(): ManagedProviderConfig[] {
    const rows = this.db.prepare("SELECT kind, base_url, credential_key FROM provider_settings ORDER BY kind").all() as Array<{ kind: ProviderKind; base_url: string | null; credential_key: string | null }>;
    return rows.map(row => ({ kind: row.kind, ...(row.base_url ? { baseUrl: row.base_url } : {}), ...(row.credential_key ? { credentialKey: row.credential_key } : {}) }));
  }

  saveProvider(config: ManagedProviderConfig): void {
    this.db.prepare(`INSERT INTO provider_settings (kind, base_url, credential_key) VALUES (@kind, @baseUrl, @credentialKey)
      ON CONFLICT(kind) DO UPDATE SET base_url = excluded.base_url, credential_key = excluded.credential_key`).run({
      kind: config.kind,
      baseUrl: config.baseUrl ?? null,
      credentialKey: config.credentialKey ?? null
    });
  }

  removeProvider(kind: ProviderKind): void {
    this.db.prepare("DELETE FROM provider_settings WHERE kind = ?").run(kind);
  }

  listModels(): RoutableModel[] {
    const rows = this.db.prepare(`SELECT id, provider, display_name, context_window, supports_vision AS vision,
      supports_tools AS tools, supports_streaming AS streaming, is_local AS local, tasks_json, priority
      FROM model_catalog ORDER BY priority DESC, provider, id`).all() as StoredModelRow[];
    return rows.map(row => ({
      id: row.id,
      provider: row.provider,
      ...(row.display_name ? { displayName: row.display_name } : {}),
      capabilities: { contextWindow: row.context_window ?? undefined, vision: row.vision === 1, tools: row.tools === 1, streaming: row.streaming === 1 },
      local: row.local === 1,
      tasks: row.tasks_json ? JSON.parse(row.tasks_json) as TaskKind[] : undefined,
      priority: row.priority
    }));
  }

  saveModel(model: RoutableModel): void {
    const upsert = this.db.prepare(`INSERT INTO model_catalog
      (id, provider, display_name, context_window, supports_vision, supports_tools, supports_streaming, is_local, tasks_json, priority)
      VALUES (@id, @provider, @displayName, @contextWindow, @vision, @tools, @streaming, @local, @tasks, @priority)
      ON CONFLICT(provider, id) DO UPDATE SET display_name = excluded.display_name, context_window = excluded.context_window,
      supports_vision = excluded.supports_vision, supports_tools = excluded.supports_tools, supports_streaming = excluded.supports_streaming,
      is_local = excluded.is_local, tasks_json = excluded.tasks_json, priority = excluded.priority`);
    upsert.run({
      id: model.id,
      provider: model.provider,
      displayName: model.displayName ?? null,
      contextWindow: model.capabilities.contextWindow ?? null,
      vision: model.capabilities.vision ? 1 : 0,
      tools: model.capabilities.tools ? 1 : 0,
      streaming: model.capabilities.streaming ? 1 : 0,
      local: model.local ? 1 : 0,
      tasks: model.tasks ? JSON.stringify(model.tasks) : null,
      priority: model.priority ?? 0
    });
  }

  removeModel(provider: ProviderKind, id: string): void {
    this.db.prepare("DELETE FROM model_catalog WHERE provider = ? AND id = ?").run(provider, id);
  }

  createAgentRun(run: StoredAgentRun, messages: ChatMessage[]): void {
    const write = this.db.transaction(() => {
      this.db.prepare(`INSERT INTO agent_runs
        (id, task_kind, private_data, cloud_allowed, status, provider, model_id, error, created_at, updated_at)
        VALUES (@id, @taskKind, @privateData, @cloudAllowed, @status, @provider, @modelId, @error, @createdAt, @updatedAt)`).run({
        id: run.id, taskKind: run.taskKind ?? null, privateData: run.privateData ? 1 : 0,
        cloudAllowed: run.cloudAllowed ? 1 : 0, status: run.status, provider: run.provider ?? null,
        modelId: run.modelId ?? null, error: run.error ?? null, createdAt: run.createdAt, updatedAt: run.updatedAt
      });
      for (const message of messages) this.appendAgentMessage(run.id, message);
    });
    write();
  }

  appendAgentMessage(runId: string, message: ChatMessage): void {
    this.db.prepare(`INSERT INTO agent_messages (run_id, sequence, message_json, created_at)
      SELECT @runId, COALESCE(MAX(sequence) + 1, 0), @message, @createdAt FROM agent_messages WHERE run_id = @runId`).run({
      runId, message: JSON.stringify(message), createdAt: new Date().toISOString()
    });
  }

  updateAgentRunModel(runId: string, provider: ProviderKind, modelId: string): void {
    this.db.prepare("UPDATE agent_runs SET provider = ?, model_id = ?, updated_at = ? WHERE id = ?")
      .run(provider, modelId, new Date().toISOString(), runId);
  }

  finishAgentRun(runId: string, status: Exclude<AgentRunStatus, "running">, error?: string): void {
    const now = new Date().toISOString();
    if (status === "cancelled") {
      const cancel = this.db.transaction(() => {
        this.db.prepare("UPDATE agent_runs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
          .run(error ?? "Run cancelled", now, runId);
        this.db.prepare("INSERT INTO agent_run_cancellations (run_id, reason, cancelled_at) VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET reason = excluded.reason, cancelled_at = excluded.cancelled_at")
          .run(runId, error ?? "Run cancelled", now);
      });
      cancel();
      return;
    }
    this.db.prepare("UPDATE agent_runs SET status = ?, error = ?, updated_at = ? WHERE id = ?")
      .run(status, error ?? null, now, runId);
  }

  cancelInterruptedAgentRuns(reason: string): number {
    const cancel = this.db.transaction(() => {
      const rows = this.db.prepare("SELECT id FROM agent_runs WHERE status = 'running'").all() as Array<{ id: string }>;
      const now = new Date().toISOString();
      const update = this.db.prepare("UPDATE agent_runs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?");
      const insert = this.db.prepare("INSERT INTO agent_run_cancellations (run_id, reason, cancelled_at) VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET reason = excluded.reason, cancelled_at = excluded.cancelled_at");
      for (const row of rows) {
        update.run(reason, now, row.id);
        insert.run(row.id, reason, now);
      }
      return rows.length;
    });
    return cancel();
  }

  getAgentRun(runId: string): StoredAgentRun | undefined {
    const row = this.db.prepare(`SELECT r.id, r.task_kind, r.private_data, r.cloud_allowed, r.status, r.provider, r.model_id, r.error, r.created_at, r.updated_at,
      CASE WHEN c.run_id IS NULL THEN 0 ELSE 1 END AS cancelled FROM agent_runs r
      LEFT JOIN agent_run_cancellations c ON c.run_id = r.id WHERE r.id = ?`).get(runId) as StoredAgentRunRow | undefined;
    return row ? agentRunFromRow(row) : undefined;
  }

  listAgentRuns(limit: number, offset: number): StoredAgentRun[] {
    const rows = this.db.prepare(`SELECT r.id, r.task_kind, r.private_data, r.cloud_allowed, r.status, r.provider, r.model_id, r.error, r.created_at, r.updated_at,
      CASE WHEN c.run_id IS NULL THEN 0 ELSE 1 END AS cancelled FROM agent_runs r
      LEFT JOIN agent_run_cancellations c ON c.run_id = r.id ORDER BY r.created_at DESC LIMIT ? OFFSET ?`).all(limit, offset) as StoredAgentRunRow[];
    return rows.map(agentRunFromRow);
  }

  listAgentMessages(runId: string): ChatMessage[] {
    const rows = this.db.prepare("SELECT message_json FROM agent_messages WHERE run_id = ? ORDER BY sequence ASC").all(runId) as Array<{ message_json: string }>;
    return rows.map(row => JSON.parse(row.message_json) as ChatMessage);
  }

  recordToolPermission(runId: string, toolName: string, allowed: boolean): void {
    this.db.prepare("INSERT INTO tool_permission_events (run_id, tool_name, allowed, created_at) VALUES (?, ?, ?, ?)")
      .run(runId, toolName, allowed ? 1 : 0, new Date().toISOString());
  }

  listToolPermissionEvents(runId: string): StoredToolPermissionEvent[] {
    return (this.db.prepare("SELECT tool_name, allowed, created_at FROM tool_permission_events WHERE run_id = ? ORDER BY id ASC").all(runId) as Array<{ tool_name: string; allowed: number; created_at: string }>)
      .map(row => ({ toolName: row.tool_name, allowed: row.allowed === 1, createdAt: row.created_at }));
  }

  setToolPermissionRule(toolName: string, effect: StoredPermissionEffect): void {
    this.db.prepare(`INSERT INTO tool_permission_rules (tool_name, effect, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(tool_name) DO UPDATE SET effect = excluded.effect, updated_at = excluded.updated_at`)
      .run(toolName, effect, new Date().toISOString());
  }

  getToolPermissionRule(toolName: string): StoredPermissionEffect | undefined {
    const row = this.db.prepare("SELECT effect FROM tool_permission_rules WHERE tool_name = ?").get(toolName) as { effect: StoredPermissionEffect } | undefined;
    return row?.effect;
  }

  listToolPermissionRules(): Array<{ toolName: string; effect: StoredPermissionEffect; updatedAt: string }> {
    return (this.db.prepare("SELECT tool_name, effect, updated_at FROM tool_permission_rules ORDER BY tool_name").all() as Array<{ tool_name: string; effect: StoredPermissionEffect; updated_at: string }>)
      .map(row => ({ toolName: row.tool_name, effect: row.effect, updatedAt: row.updated_at }));
  }

  removeToolPermissionRule(toolName: string): void {
    this.db.prepare("DELETE FROM tool_permission_rules WHERE tool_name = ?").run(toolName);
  }

  removeAgentRun(runId: string): void {
    this.db.prepare("DELETE FROM agent_runs WHERE id = ?").run(runId);
  }

  /** Update provider and model together so a model cannot reference a missing provider. */
  saveConfiguration(provider: ManagedProviderConfig, models: RoutableModel[]): void {
    const write = this.db.transaction(() => {
      this.saveProvider(provider);
      for (const model of models) {
        if (model.provider !== provider.kind) throw new Error(`Model ${model.id} belongs to ${model.provider}, expected ${provider.kind}`);
        this.saveModel(model);
      }
    });
    write();
  }

  close(): void { this.db.close(); }
}

function agentRunFromRow(row: StoredAgentRunRow): StoredAgentRun {
  return {
    id: row.id, ...(row.task_kind ? { taskKind: row.task_kind } : {}), privateData: row.private_data === 1,
    cloudAllowed: row.cloud_allowed === 1, status: row.cancelled === 1 ? "cancelled" : row.status, ...(row.provider ? { provider: row.provider } : {}),
    ...(row.model_id ? { modelId: row.model_id } : {}), ...(row.error ? { error: row.error } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at
  };
}
