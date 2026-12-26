import type { ManagementRpcMethod, ManagementRpcMethods } from "./model-management-protocol.js";
import type { AgentStreamEvent } from "../agent/agent-engine.js";

interface PendingRequest { resolve(value: unknown): void; reject(error: Error): void; cleanup?(): void }
export interface BridgePermissionRequest { requestId: string; toolName: string; input: Record<string, unknown> }

/** Browser-side WebSocket client used by the React/Tauri UI. */
export class ModelManagementBridgeClient {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly permissionListeners = new Set<(request: BridgePermissionRequest) => void>();
  private readonly permissionCancelledListeners = new Set<(requestId: string) => void>();
  private readonly streamListeners = new Map<string, (event: AgentStreamEvent) => void>();
  private nextId = 0;
  private authenticated = false;
  private authResolve?: () => void;
  private authReject?: (error: Error) => void;

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", event => this.onMessage(event.data));
    socket.addEventListener("close", () => this.failAll(new Error("BatonAI management bridge closed")));
    socket.addEventListener("error", () => this.failAll(new Error("BatonAI management bridge connection failed")));
  }

  static async connect(url: string, token: string): Promise<ModelManagementBridgeClient> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.close();
        reject(new Error("Management bridge connection timed out"));
      }, 5000);
      socket.addEventListener("open", () => { clearTimeout(timeout); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timeout); reject(new Error("Could not connect to management bridge")); }, { once: true });
    });
    const client = new ModelManagementBridgeClient(socket);
    await client.authenticate(token);
    return client;
  }

  async request<M extends ManagementRpcMethod>(method: M, params: ManagementRpcMethods[M]["params"], signal?: AbortSignal): Promise<ManagementRpcMethods[M]["result"]> {
    return this.sendRequest(method, params, undefined, signal);
  }

  async requestStream(params: ManagementRpcMethods["agent.stream"]["params"], onEvent: (event: AgentStreamEvent) => void, signal?: AbortSignal): Promise<ManagementRpcMethods["agent.stream"]["result"]> {
    return this.sendRequest("agent.stream", params, onEvent, signal);
  }

  private async sendRequest<M extends ManagementRpcMethod>(method: M, params: ManagementRpcMethods[M]["params"], onEvent?: (event: AgentStreamEvent) => void, signal?: AbortSignal): Promise<ManagementRpcMethods[M]["result"]> {
    if (!this.authenticated || this.socket.readyState !== WebSocket.OPEN) throw new Error("Management bridge is not connected");
    if (signal?.aborted) throw new Error("Agent run cancelled");
    const id = String(++this.nextId);
    if (onEvent) this.streamListeners.set(id, onEvent);
    return new Promise<ManagementRpcMethods[M]["result"]>((resolve, reject) => {
      const pending: PendingRequest = { resolve: value => resolve(value as ManagementRpcMethods[M]["result"]), reject };
      this.pending.set(id, pending);
      let sent = false;
      if (signal) {
        const onAbort = () => {
          if (!sent) {
            this.pending.delete(id);
            this.streamListeners.delete(id);
            pending.cleanup?.();
            reject(new Error("Agent run cancelled"));
            return;
          }
          if (this.socket.readyState === WebSocket.OPEN) {
            try { this.socket.send(JSON.stringify({ type: "cancel-run", id })); }
            catch (error) {
              this.pending.delete(id);
              this.streamListeners.delete(id);
              pending.cleanup?.();
              reject(error instanceof Error ? error : new Error(String(error)));
              return;
            }
          }
          this.streamListeners.delete(id);
          pending.cleanup?.();
        };
        pending.cleanup = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) { onAbort(); return; }
      }
      try { this.socket.send(JSON.stringify({ id, method, params })); sent = true; }
      catch (error) { this.pending.delete(id); this.streamListeners.delete(id); pending.cleanup?.(); reject(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  close() { this.socket.close(1000, "UI closed management bridge"); }

  onPermissionRequest(listener: (request: BridgePermissionRequest) => void): () => void {
    this.permissionListeners.add(listener);
    return () => this.permissionListeners.delete(listener);
  }

  onPermissionCancelled(listener: (requestId: string) => void): () => void {
    this.permissionCancelledListeners.add(listener);
    return () => this.permissionCancelledListeners.delete(listener);
  }

  respondPermission(requestId: string, allowed: boolean, remember?: "allow" | "deny" | "ask") {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error("Management bridge is not connected");
    this.socket.send(JSON.stringify({ type: "permission-response", requestId, allowed, ...(remember ? { remember } : {}) }));
  }

  private authenticate(token: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.authResolve = undefined;
        this.authReject = undefined;
        this.socket.close();
        reject(new Error("Management bridge authentication timed out"));
      }, 5000);
      this.authResolve = () => { clearTimeout(timeout); this.authenticated = true; resolve(); };
      this.authReject = error => { clearTimeout(timeout); reject(error); };
      this.socket.send(JSON.stringify({ type: "authenticate", token }));
    });
  }

  private onMessage(data: unknown) {
    let message: Record<string, unknown>;
    try { message = JSON.parse(typeof data === "string" ? data : String(data)) as Record<string, unknown>; }
    catch { this.failAll(new Error("Management bridge sent invalid JSON")); return; }
    if (message.type === "authenticated") { this.authResolve?.(); this.authResolve = undefined; this.authReject = undefined; return; }
    if (message.type === "permission-request" && typeof message.requestId === "string" && typeof message.toolName === "string" && message.input && typeof message.input === "object" && !Array.isArray(message.input)) {
      const request = { requestId: message.requestId, toolName: message.toolName, input: message.input as Record<string, unknown> };
      for (const listener of this.permissionListeners) listener(request);
      return;
    }
    if (message.type === "permission-cancelled" && typeof message.requestId === "string") {
      for (const listener of this.permissionCancelledListeners) listener(message.requestId);
      return;
    }
    if (message.type === "stream-event" && typeof message.id === "string" && message.event && typeof message.event === "object") {
      const event = message.event as AgentStreamEvent;
      if ((event.type === "text" && typeof event.text === "string") || (event.type === "round" && typeof event.round === "number") || (event.type === "task" && typeof event.taskId === "string") || (event.type === "progress" && ["model", "prepare", "approval", "execute", "observe", "verify"].includes(event.phase) && typeof event.round === "number" && (event.tool === undefined || typeof event.tool === "string"))) this.streamListeners.get(message.id)?.(event);
      return;
    }
    if (message.ok === false && message.id === undefined && !this.authenticated) {
      this.authReject?.(new Error(typeof message.error === "string" ? message.error : "Authentication failed"));
      return;
    }
    if (typeof message.id !== "string") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    this.streamListeners.delete(message.id);
    pending.cleanup?.();
    if (message.ok === true) pending.resolve(message.result);
    else pending.reject(new Error(typeof message.error === "string" ? message.error : "Management operation failed"));
  }

  private failAll(error: Error) {
    this.authReject?.(error);
    this.authReject = undefined;
    for (const pending of this.pending.values()) { pending.cleanup?.(); pending.reject(error); }
    this.pending.clear();
    this.streamListeners.clear();
  }
}
