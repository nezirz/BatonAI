import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { RawData } from "ws";
import type { ModelManagementService } from "../models/model-management-service.js";
import type { ManagedProviderConfig } from "../models/model-manager.js";
import type { ProviderKind, TaskKind } from "../providers/base/types.js";
import type { RoutableModel } from "../router/model-router.js";
import type { AgentApplicationService, AgentExecutionRequest } from "../agent/agent-application-service.js";
import type { AgentStreamEvent } from "../agent/agent-engine.js";
import type { PermissionPromptDecision } from "../agent/permission-manager.js";
import { isProviderKind, type ManagementRpcMethod } from "./model-management-protocol.js";

export function createManagementBridgeToken(): string { return randomBytes(32).toString("base64url"); }

/** Loopback-only transport. The Tauri host should create/pass a fresh token per launch. */
export class ModelManagementBridgeServer {
  private readonly server: WebSocketServer;
  private readonly httpServer: Server;
  private readonly permissionRequests = new Map<string, { socket: WebSocket; resolve(decision: PermissionPromptDecision): void; reject(error: Error): void; timer: NodeJS.Timeout; signal?: AbortSignal; onAbort?: () => void }>();
  private readonly activeRuns = new Set<{ id: string; socket: WebSocket; controller: AbortController }>();
  private readonly inFlightOperations = new Set<Promise<void>>();
  private started = false;
  private closed = false;

  constructor(private readonly service: ModelManagementService, private readonly token: string, private readonly port = 0, private readonly agent?: AgentApplicationService) {
    if (token.length < 40) throw new Error("Management bridge token is too short");
    this.server = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
    this.httpServer = createServer();
    this.httpServer.on("upgrade", (request, socket, head) => {
      if (this.closed || request.url !== "/") { socket.destroy(); return; }
      this.server.handleUpgrade(request, socket, head, client => this.server.emit("connection", client, request));
    });
    this.server.on("connection", socket => this.authenticate(socket));
  }

  async start(): Promise<{ url: string }> {
    if (this.started) throw new Error("Management bridge is already started");
    if (this.closed) throw new Error("Management bridge is closed");
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(this.port, "127.0.0.1", resolve);
    });
    this.started = true;
    const address = this.httpServer.address() as AddressInfo;
    return { url: `ws://127.0.0.1:${address.port}` };
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.closed = true;
    const clients = [...this.server.clients];
    for (const client of clients) client.terminate();
    await Promise.all(clients.map(client => client.readyState === WebSocket.CLOSED ? Promise.resolve() : new Promise<void>(resolve => client.once("close", () => resolve()))));
    await Promise.allSettled([...this.inFlightOperations]);
    await new Promise<void>((resolve, reject) => this.httpServer.close(error => error ? reject(error) : resolve()));
    this.started = false;
  }

  private authenticate(socket: WebSocket) {
    let authenticated = false;
    const timer = setTimeout(() => socket.close(4001, "Authentication timed out"), 5000);
    const onMessage = async (raw: RawData) => {
      let message: Record<string, unknown>;
      try { message = object(JSON.parse(raw.toString())); }
      catch { socket.close(4002, "Invalid JSON"); return; }

      if (!authenticated) {
        if (message.type !== "authenticate" || !safeEqual(message.token, this.token)) {
          socket.close(4003, "Authentication failed");
          return;
        }
        authenticated = true;
        clearTimeout(timer);
        socket.send(JSON.stringify({ type: "authenticated" }));
        return;
      }

      if (message.type === "permission-response") {
        this.resolvePermission(socket, message);
        return;
      }
      if (message.type === "cancel-run") {
        if (typeof message.id === "string") {
          for (const run of this.activeRuns) if (run.socket === socket && run.id === message.id) run.controller.abort(new Error("Agent run cancelled by user"));
        }
        return;
      }
      if (typeof message.id !== "string" || typeof message.method !== "string") {
        send(socket, { ok: false, code: "invalid_request", error: "Request requires string id and method" });
        return;
      }
      try {
        const controller = ["agent.run", "agent.stream", "voice.transcribe", "voice.suggest"].includes(message.method) ? new AbortController() : undefined;
        const activeRun = controller ? { id: message.id, socket, controller } : undefined;
        if (activeRun) this.activeRuns.add(activeRun);
        let result: unknown;
        try {
          const onStreamEvent = (event: AgentStreamEvent) => send(socket, { type: "stream-event", id: message.id as string, event });
          result = await this.dispatch(message.method as ManagementRpcMethod, message.params, socket, controller?.signal, onStreamEvent);
        } finally {
          if (activeRun) this.activeRuns.delete(activeRun);
        }
        send(socket, { id: message.id, ok: true, result: result ?? null });
      } catch (error) {
        send(socket, { id: message.id, ok: false, code: "operation_failed", error: error instanceof Error ? error.message : String(error) });
      }
    };
    socket.on("message", raw => {
      const operation = onMessage(raw);
      this.inFlightOperations.add(operation);
      void operation.then(() => this.inFlightOperations.delete(operation), () => this.inFlightOperations.delete(operation));
    });
    socket.on("close", () => {
      clearTimeout(timer);
      for (const run of this.activeRuns) if (run.socket === socket) { run.controller.abort(new Error("UI disconnected")); this.activeRuns.delete(run); }
      for (const [id, request] of this.permissionRequests) if (request.socket === socket) {
        clearTimeout(request.timer); request.signal?.removeEventListener("abort", request.onAbort!); request.reject(new Error("UI disconnected during tool permission prompt")); this.permissionRequests.delete(id);
      }
    });
  }

  private dispatch(method: ManagementRpcMethod, params: unknown, socket: WebSocket, signal?: AbortSignal, onStreamEvent?: (event: AgentStreamEvent) => void): Promise<unknown> | unknown {
    switch (method) {
      case "snapshot.get": return this.service.getSnapshot();
      case "provider.list": return this.service.getProviderSettings();
      case "provider.save": return this.service.saveProvider(parseProviderConfig(params));
      case "provider.remove": return this.service.removeProvider(parseProvider(params).provider);
      case "provider.check": return this.service.checkProvider(parseProvider(params).provider);
      case "credential.save": {
        const input = object(params);
        const provider = parseProvider(input).provider;
        if (typeof input.value !== "string" || !input.value) throw new Error("Credential value is required");
        return this.service.saveCredential(provider, input.value);
      }
      case "credential.remove": return this.service.removeCredential(parseProvider(params).provider);
      case "model.save": return this.service.saveModel(parseModel(params));
      case "model.check": {
        const input = object(params);
        const provider = parseProvider(input).provider;
        if (typeof input.id !== "string" || !input.id) throw new Error("Model id is required");
        return this.service.checkModel(provider, input.id);
      }
      case "model.remove": {
        const input = object(params);
        const provider = parseProvider(input).provider;
        if (typeof input.id !== "string" || !input.id) throw new Error("Model id is required");
        return this.service.removeModel(provider, input.id);
      }
      case "agent.run": {
        if (!this.agent) throw new Error("Agent runtime is not enabled");
        const request = parseAgentExecutionRequest(params);
        return this.agent.run(request, (toolName, input) => this.requestPermission(socket, toolName, input, signal), signal);
      }
      case "agent.stream": {
        if (!this.agent) throw new Error("Agent runtime is not enabled");
        if (!onStreamEvent) throw new Error("Agent stream event channel is unavailable");
        const request = parseAgentExecutionRequest(params);
        return this.agent.stream(request, (toolName, input) => this.requestPermission(socket, toolName, input, signal), onStreamEvent, signal);
      }
      case "task.list": {
        if (!this.agent) throw new Error("Agent runtime is not enabled");
        const input = object(params);
        const limit = input.limit === undefined ? undefined : parseInteger(input.limit, "limit");
        const offset = input.offset === undefined ? undefined : parseInteger(input.offset, "offset");
        return this.agent.listHistory(limit, offset);
      }
      case "task.get": {
        if (!this.agent) throw new Error("Agent runtime is not enabled");
        const input = object(params);
        if (typeof input.id !== "string") throw new Error("Task id is required");
        return this.agent.getHistory(input.id) ?? null;
      }
      case "task.delete": {
        if (!this.agent) throw new Error("Agent runtime is not enabled");
        const input = object(params);
        if (typeof input.id !== "string") throw new Error("Task id is required");
        return this.agent.deleteHistory(input.id);
      }
      case "permission.rules": {
        if (!this.agent) throw new Error("Agent runtime is not enabled");
        return this.agent.permissionRules();
      }
      case "permission.rule.set": {
        if (!this.agent) throw new Error("Agent runtime is not enabled");
        const input = object(params);
        if (typeof input.toolName !== "string" || typeof input.effect !== "string" || !["allow", "deny", "ask"].includes(input.effect)) throw new Error("Tool name and a valid permission effect are required");
        return this.agent.setPermissionRule(input.toolName, input.effect as "allow" | "deny" | "ask");
      }
      case "permission.rule.remove": {
        if (!this.agent) throw new Error("Agent runtime is not enabled");
        const input = object(params);
        if (typeof input.toolName !== "string") throw new Error("Tool name is required");
        return this.agent.removePermissionRule(input.toolName);
      }
      case "voice.transcribe": {
        const input = object(params);
        if (typeof input.audioBase64 !== "string" || !input.audioBase64) throw new Error("Recorded voice audio is required");
        if (input.audioBase64.length > 3_000_000) throw new Error("Voice recordings can be up to 60 seconds long");
        if (input.audioBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.audioBase64)) throw new Error("Voice audio must be valid base64 WAV data");
        return transcribeLocalVoice(input.audioBase64, signal);
      }
      case "voice.suggest": {
        const input = object(params);
        if (typeof input.transcript !== "string" || !input.transcript.trim() || input.transcript.length > 4000) throw new Error("A transcript of 1 to 4000 characters is required");
        if (input.preferredModelId !== undefined && typeof input.preferredModelId !== "string") throw new Error("Preferred model id must be a string");
        return this.service.suggestVoiceCorrection(input.transcript, input.preferredModelId, signal);
      }
      default: throw new Error(`Unknown management method: ${String(method)}`);
    }
  }

  private requestPermission(socket: WebSocket, toolName: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<PermissionPromptDecision> {
    if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("UI connection closed before tool approval"));
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Agent run cancelled"));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        this.permissionRequests.delete(requestId);
        send(socket, { type: "permission-cancelled", requestId });
        reject(new Error("Tool permission prompt timed out"));
      }, 120_000);
      const onAbort = () => {
        clearTimeout(timer);
        this.permissionRequests.delete(requestId);
        send(socket, { type: "permission-cancelled", requestId });
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Agent run cancelled"));
      };
      this.permissionRequests.set(requestId, { socket, resolve, reject, timer, signal, onAbort });
      signal?.addEventListener("abort", onAbort, { once: true });
      send(socket, { type: "permission-request", requestId, toolName, input });
    });
  }

  private resolvePermission(socket: WebSocket, message: Record<string, unknown>) {
    if (typeof message.requestId !== "string" || typeof message.allowed !== "boolean") return;
    const pending = this.permissionRequests.get(message.requestId);
    if (!pending || pending.socket !== socket) return;
    if (message.remember !== undefined && message.remember !== "allow" && message.remember !== "deny" && message.remember !== "ask") return;
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener("abort", pending.onAbort!);
    this.permissionRequests.delete(message.requestId);
    pending.resolve({ allowed: message.allowed, ...(message.remember ? { remember: message.remember } : {}) });
  }
}

async function transcribeLocalVoice(audioBase64: string, signal?: AbortSignal): Promise<string> {
  let response: Response;
  try {
    response = await fetch("http://127.0.0.1:11434/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "frozenlab/qwen3-asr:0.6b",
        stream: false,
        options: { temperature: 0 },
        messages: [{ role: "user", content: "", images: [audioBase64] }]
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000)
    });
  } catch (error) {
    throw new Error(`Could not reach local Ollama for transcription: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await response.json() as { error?: string; message?: { content?: string } };
  if (!response.ok) throw new Error(body.error ?? `Ollama transcription failed (HTTP ${response.status})`);
  const output = body.message?.content?.trim() ?? "";
  const marker = output.indexOf("<asr_text>");
  const transcript = (marker >= 0 ? output.slice(marker + "<asr_text>".length).split("</asr_text>")[0] : output).trim();
  if (!transcript) throw new Error("Qwen3-ASR did not recognize any speech");
  return transcript;
}

function safeEqual(value: unknown, token: string): boolean {
  if (typeof value !== "string") return false;
  const left = Buffer.from(value);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

function parseProvider(value: unknown): { provider: ProviderKind } {
  const input = object(value);
  if (!isProviderKind(input.provider)) throw new Error("Unknown provider kind");
  return { provider: input.provider };
}

function parseProviderConfig(value: unknown): ManagedProviderConfig {
  const input = object(value);
  if (!isProviderKind(input.kind)) throw new Error("Unknown provider kind");
  if (input.baseUrl !== undefined && typeof input.baseUrl !== "string") throw new Error("baseUrl must be a string");
  if (input.credentialKey !== undefined && typeof input.credentialKey !== "string") throw new Error("credentialKey must be a string");
  return { kind: input.kind, ...(typeof input.baseUrl === "string" ? { baseUrl: input.baseUrl } : {}), ...(typeof input.credentialKey === "string" ? { credentialKey: input.credentialKey } : {}) };
}

function parseModel(value: unknown): RoutableModel {
  const input = object(value);
  if (typeof input.id !== "string" || !input.id.trim()) throw new Error("Model id is required");
  if (!isProviderKind(input.provider)) throw new Error("Unknown provider kind");
  const capabilities = object(input.capabilities);
  if (typeof capabilities.vision !== "boolean" || typeof capabilities.tools !== "boolean" || typeof capabilities.streaming !== "boolean") throw new Error("Model capabilities must include vision, tools, and streaming booleans");
  if (capabilities.contextWindow !== undefined && (typeof capabilities.contextWindow !== "number" || capabilities.contextWindow <= 0)) throw new Error("contextWindow must be a positive number");
  if (typeof input.local !== "boolean") throw new Error("Model local flag is required");
  const validTasks = new Set(["general", "simple", "vision", "coding", "planning", "private"]);
  if (input.tasks !== undefined && (!Array.isArray(input.tasks) || input.tasks.some(task => typeof task !== "string" || !validTasks.has(task)))) throw new Error("Model tasks contain an unsupported task kind");
  if (input.priority !== undefined && typeof input.priority !== "number") throw new Error("Model priority must be numeric");
  return input as unknown as RoutableModel;
}

function parseAgentExecutionRequest(value: unknown): AgentExecutionRequest {
  const input = object(value);
  if (!Array.isArray(input.messages) || input.messages.length === 0) throw new Error("Agent run requires at least one chat message");
  const roles = new Set(["system", "user", "assistant", "tool"]);
  let totalImageCharacters = 0;
  const messages = input.messages.map((item, index) => {
    const message = object(item);
    if (typeof message.role !== "string" || !roles.has(message.role)) throw new Error(`Message ${index} has an unsupported role`);
    if (typeof message.content !== "string") throw new Error(`Message ${index} content must be a string`);
    if (message.images === undefined) return message as unknown as AgentExecutionRequest["messages"][number];
    if (!Array.isArray(message.images) || message.images.length > 4) throw new Error(`Message ${index} must have at most four images`);
    const images = message.images.map((imageValue, imageIndex) => {
      const image = object(imageValue);
      if (image.mediaType !== "image/png" && image.mediaType !== "image/jpeg" && image.mediaType !== "image/webp") throw new Error(`Message ${index} image ${imageIndex} has an unsupported media type`);
      if (typeof image.data !== "string" || image.data.length === 0 || image.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) throw new Error(`Message ${index} image ${imageIndex} must contain base64 data`);
      totalImageCharacters += image.data.length;
      if (totalImageCharacters > 11_200_000) throw new Error("Agent run image attachments exceed the 11.2 MB encoded limit");
      return { mediaType: image.mediaType, data: image.data };
    });
    return { ...message, images } as unknown as AgentExecutionRequest["messages"][number];
  });
  const taskKinds = new Set<TaskKind>(["general", "simple", "vision", "coding", "planning", "private"]);
  if (input.task !== undefined && (typeof input.task !== "string" || !taskKinds.has(input.task as TaskKind))) throw new Error("Unsupported task kind");
  if (input.privateData !== undefined && typeof input.privateData !== "boolean") throw new Error("privateData must be boolean");
  if (input.allowCloud !== undefined && typeof input.allowCloud !== "boolean") throw new Error("allowCloud must be boolean");
  if (input.preferredModelId !== undefined && typeof input.preferredModelId !== "string") throw new Error("preferredModelId must be a string");
  return { messages, ...(input.task ? { task: input.task as TaskKind } : {}), ...(typeof input.privateData === "boolean" ? { privateData: input.privateData } : {}), ...(typeof input.allowCloud === "boolean" ? { allowCloud: input.allowCloud } : {}), ...(typeof input.preferredModelId === "string" ? { preferredModelId: input.preferredModelId } : {}) };
}

function send(socket: WebSocket, message: Record<string, unknown>) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function parseInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${label} must be an integer`);
  return value;
}
