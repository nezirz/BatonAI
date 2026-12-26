import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ModelManagementBridgeClient } from "../../src/bridge/management-bridge-client.js";
import type { AgentProgressPhase } from "../../src/agent/agent-engine.js";
import type { AgentRunHistory } from "../../src/agent/task-history-store.js";
import type { StoredAgentRun, StoredPermissionEffect } from "../../src/models/catalog-store.js";
import type { ChatMessage, ImageContent, ModelDescriptor, TaskKind } from "../../src/providers/base/types.js";
import { compactImageContext } from "../../src/providers/base/image-context.js";
import { startLocalVoiceCapture, type LocalVoiceCapture } from "./voice/local-voice-recorder.js";
import { emptyVoiceDraft, receiveVoiceTranscript, voiceDraftPrompt, type VoiceDraft } from "./voice/voice-dialogue.js";

interface AgentViewProps {
  client: ModelManagementBridgeClient;
  models: ModelDescriptor[];
  preferredModelId: string;
  onPreferredModelChange(modelId: string): void;
  onError(message: string): void;
  onOpenModels(): void;
  onCompactHeightChange(height: number): void;
  initialMessages?: ChatMessage[];
  onMessagesChange?(messages: ChatMessage[]): void;
}

interface PermissionRule { toolName: string; effect: StoredPermissionEffect; updatedAt: string }
interface AttachedImage { name: string; image: ImageContent; size: number }

export function AgentView({ client, models, preferredModelId, onPreferredModelChange, onError, onOpenModels, onCompactHeightChange, initialMessages = [], onMessagesChange }: AgentViewProps) {
  const [runs, setRuns] = useState<StoredAgentRun[]>([]);
  const [rules, setRules] = useState<PermissionRule[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages);
  const [input, setInput] = useState("");
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);
  const [task, setTask] = useState<TaskKind>("general");
  const [privateData, setPrivateData] = useState(false);
  const [allowCloud, setAllowCloud] = useState(false);
  const [currentTaskId, setCurrentTaskId] = useState("");
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [activeCommand, setActiveCommand] = useState("");
  const [progress, setProgress] = useState("Preparing request");
  const [startedAt, setStartedAt] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const stopRun = useCallback(() => {
    if (!activeRun.current) return;
    setCancelling(true);
    activeRun.current.abort(new Error("Stopped by user"));
  }, []);
  useEffect(() => {
    if (!busy || !startedAt) return;
    const tick = () => setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    tick();
    const timer = window.setInterval(tick, 250);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) stopRun(); };
    window.addEventListener("keydown", escape);
    return () => { window.clearInterval(timer); window.removeEventListener("keydown", escape); };
  }, [busy, startedAt, stopRun]);
  const activeRun = useRef<AbortController | null>(null);
  const [streamingText, setStreamingText] = useState("");
  const [outcome, setOutcome] = useState("");
  useEffect(() => {
    if (!outcome) return;
    const timer = window.setTimeout(() => setOutcome(""), 8000);
    return () => window.clearTimeout(timer);
  }, [outcome]);
  const [localError, setLocalError] = useState("");
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceTranscribing, setVoiceTranscribing] = useState(false);
  const [voiceSessionOn, setVoiceSessionOn] = useState(false);
  const [voiceTranscript, setVoiceTranscript] = useState("");
  const voiceCapture = useRef<LocalVoiceCapture | null>(null);
  const voiceToggle = useRef<() => void>(() => {});
  const voiceSpeechEnd = useRef<() => void>(() => {});
  const voiceSessionActive = useRef(false);
  const voiceSessionEpoch = useRef(0);
  const [voiceDraft, setVoiceDraft] = useState<VoiceDraft>(emptyVoiceDraft);
  const voiceDraftRef = useRef<VoiceDraft>(emptyVoiceDraft());
  const [voiceQuestion, setVoiceQuestion] = useState("");
  const [voiceEditing, setVoiceEditing] = useState(false);
  const voiceEditingRef = useRef(false);
  const voiceCaptureStarting = useRef<number | null>(null);
  const voiceRequest = useRef<AbortController | null>(null);
  const voiceExecuting = useRef(false);
  const conversation = useRef<ChatMessage[]>(initialMessages);
  const runLatest = useRef<(text: string) => Promise<void>>(async () => {});
  const compactPanel = useRef<HTMLElement | null>(null);

  const setConversation = (next: ChatMessage[]) => { conversation.current = next; setMessages(next); onMessagesChange?.(next); };
  const updateVoiceDraft = (next: VoiceDraft) => { voiceDraftRef.current = next; setVoiceDraft(next); };

  const refresh = useCallback(async () => {
    try {
      const [nextRuns, nextRules] = await Promise.all([
        client.request("task.list", { limit: 50, offset: 0 }),
        client.request("permission.rules", undefined)
      ]);
      setRuns(nextRuns);
      setRules(nextRules);
    } catch (reason) { setLocalError(reason instanceof Error ? reason.message : String(reason)); }
  }, [client]);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => () => {
    voiceSessionActive.current = false;
    voiceSessionEpoch.current += 1;
    voiceRequest.current?.abort();
    activeRun.current?.abort(new Error("Agent view closed"));
    void voiceCapture.current?.cancel();
  }, []);

  const run = async (spokenText?: string) => {
    const text = (spokenText ?? input).trim();
    if ((!text && attachedImages.length === 0) || activeRun.current || (voiceSessionActive.current && spokenText === undefined)) return;
    const nextMessages: ChatMessage[] = [...conversation.current, { role: "user", content: text, ...(attachedImages.length ? { images: attachedImages.map(item => item.image) } : {}) }];
    const controller = new AbortController();
    activeRun.current = controller;
    setOutcome("");
    setActiveCommand(text);
    setProgress("Preparing request");
    setStartedAt(Date.now());
    setElapsed(0);
    setCancelling(false);
    setConversation(nextMessages);
    setInput(""); setBusy(true); setLocalError(""); setStreamingText("");
    setAllowCloud(false);
    let runTaskId = "";
    try {
      const result = await client.requestStream({
        messages: compactImageContext(nextMessages).messages,
        task,
        privateData: privateData || task === "private",
        allowCloud: allowCloud && task !== "private",
        ...(preferredModelId ? { preferredModelId } : {})
      }, event => {
        if (event.type === "text") setStreamingText(current => current + event.text);
        else if (event.type === "task") { runTaskId = event.taskId; setCurrentTaskId(event.taskId); }
        else if (event.type === "progress") setProgress(progressLabel(event.phase, event.tool));
        else if (event.type === "round") setProgress("Preparing next action");
      }, controller.signal);
      setConversation(restoreLocalImages(result.messages, nextMessages));
      setOutcome(result.response.content.trim());
      setAttachedImages([]);
      setStreamingText("");
      setCurrentTaskId(result.taskId ?? "");
      void refresh();
    } catch (reason) {
      if (runTaskId) {
        try {
          const history = await client.request("task.get", { id: runTaskId });
          if (history) setConversation(restoreLocalImages(history.messages, nextMessages));
        } catch {}
      }
      setConversation([...conversation.current, { role: "assistant", content: "The task was interrupted. Some earlier actions may already have completed; inspect the current app before continuing and do not repeat completed actions automatically." }]);
      if (controller.signal.aborted) {
        setStreamingText(""); setLocalError(""); void refresh();
        return;
      }
      const message = reason instanceof Error ? reason.message : String(reason);
      setLocalError(message); onError(message);
    } finally { if (activeRun.current === controller) activeRun.current = null; setBusy(false); setCancelling(false); }
  };

  runLatest.current = run;

  const startVoiceCapture = async (epoch: number) => {
    if (!voiceSessionActive.current || epoch !== voiceSessionEpoch.current || voiceCapture.current || voiceCaptureStarting.current === epoch || voiceRequest.current || voiceExecuting.current || activeRun.current || voiceEditingRef.current) return;
    voiceCaptureStarting.current = epoch;
    setVoiceBusy(true);
    try {
      const capture = await startLocalVoiceCapture(() => voiceSpeechEnd.current());
      if (!voiceSessionActive.current || epoch !== voiceSessionEpoch.current || voiceEditingRef.current) {
        await capture.cancel();
        return;
      }
      voiceCapture.current = capture;
      setVoiceListening(true);
    } catch (reason) {
      if (epoch === voiceSessionEpoch.current) {
        voiceSessionActive.current = false;
        setVoiceSessionOn(false);
        setVoiceListening(false);
        setLocalError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (voiceCaptureStarting.current === epoch) voiceCaptureStarting.current = null;
      if (epoch === voiceSessionEpoch.current) setVoiceBusy(false);
    }
  };

  const resetVoiceInput = async () => {
    const epoch = ++voiceSessionEpoch.current;
    voiceRequest.current?.abort();
    voiceRequest.current = null;
    const capture = voiceCapture.current;
    voiceCapture.current = null;
    setVoiceListening(false);
    setVoiceTranscribing(false);
    setVoiceBusy(false);
    await capture?.cancel().catch(() => undefined);
    return epoch;
  };

  const restartVoiceDraft = async (next: VoiceDraft, editing = false) => {
    updateVoiceDraft(next);
    voiceEditingRef.current = editing;
    setVoiceEditing(editing);
    setVoiceQuestion("");
    setVoiceTranscript("");
    setLocalError("");
    const epoch = await resetVoiceInput();
    if (!editing) await startVoiceCapture(epoch);
  };

  const stopVoiceSession = async () => {
    voiceSessionActive.current = false;
    setVoiceSessionOn(false);
    updateVoiceDraft(emptyVoiceDraft());
    voiceEditingRef.current = false;
    setVoiceEditing(false);
    setVoiceQuestion("");
    setVoiceTranscript("");
    await resetVoiceInput();
  };

  const startVoiceSession = async () => {
    if (activeRun.current || voiceSessionActive.current || models.length === 0) return;
    const epoch = ++voiceSessionEpoch.current;
    voiceSessionActive.current = true;
    setVoiceSessionOn(true);
    updateVoiceDraft(emptyVoiceDraft());
    setLocalError("");
    await startVoiceCapture(epoch);
  };

  const executeVoiceCommand = async (text: string) => {
    if (voiceExecuting.current || activeRun.current || !voiceSessionActive.current || !text.trim()) return;
    voiceExecuting.current = true;
    updateVoiceDraft(emptyVoiceDraft());
    setVoiceTranscript("");
    setVoiceQuestion("");
    const epoch = await resetVoiceInput();
    try {
      if (!voiceSessionActive.current || epoch !== voiceSessionEpoch.current) return;
      setVoiceBusy(true);
      await runLatest.current(text);
    } finally {
      voiceExecuting.current = false;
      if (epoch === voiceSessionEpoch.current) {
        setVoiceBusy(false);
        await startVoiceCapture(epoch);
      }
    }
  };

  const confirmVoiceDraft = async () => {
    const draft = voiceDraftRef.current;
    if (draft.phase === "confirm" && !voiceEditingRef.current) await executeVoiceCommand(draft.text);
  };

  const suggestVoiceCorrection = async () => {
    const draft = voiceDraftRef.current;
    if (!draft.text || activeRun.current || voiceExecuting.current) return;
    const epoch = await resetVoiceInput();
    if (!voiceSessionActive.current || epoch !== voiceSessionEpoch.current) return;
    const controller = new AbortController();
    voiceRequest.current = controller;
    setVoiceBusy(true);
    try {
      const result = await client.request("voice.suggest", { transcript: draft.text, ...(preferredModelId ? { preferredModelId } : {}) }, controller.signal);
      if (epoch !== voiceSessionEpoch.current || !voiceSessionActive.current) return;
      updateVoiceDraft({ ...draft, phase: "confirm", text: result.suggestion });
      setVoiceQuestion(result.question);
    } catch (reason) {
      if (epoch === voiceSessionEpoch.current && !controller.signal.aborted) setLocalError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (voiceRequest.current === controller) voiceRequest.current = null;
      if (epoch === voiceSessionEpoch.current) { setVoiceBusy(false); await startVoiceCapture(epoch); }
    }
  };

  const finishVoiceSegment = async () => {
    const epoch = voiceSessionEpoch.current;
    const capture = voiceCapture.current;
    if (!voiceSessionActive.current || !capture || voiceEditingRef.current) return;
    voiceCapture.current = null;
    const controller = new AbortController();
    voiceRequest.current = controller;
    setVoiceListening(false);
    setVoiceBusy(true);
    setVoiceTranscribing(true);
    try {
      const audioBase64 = await capture.stop();
      if (!voiceSessionActive.current || epoch !== voiceSessionEpoch.current) return;
      const transcript = (await client.request("voice.transcribe", { audioBase64 }, controller.signal)).trim();
      if (!voiceSessionActive.current || epoch !== voiceSessionEpoch.current) return;
      setLocalError("");
      const next = receiveVoiceTranscript(voiceDraftRef.current, transcript);
      updateVoiceDraft(next.draft);
      setVoiceTranscript(next.draft.phase === "command" ? "" : transcript);
      setVoiceQuestion("");
      setVoiceTranscribing(false);
      voiceRequest.current = null;
      if (next.command) await executeVoiceCommand(next.command);
    } catch (reason) {
      if (voiceSessionActive.current && epoch === voiceSessionEpoch.current && !controller.signal.aborted) setLocalError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (voiceRequest.current === controller) voiceRequest.current = null;
      if (epoch === voiceSessionEpoch.current) {
        setVoiceTranscribing(false);
        setVoiceBusy(false);
        await startVoiceCapture(epoch);
      }
    }
  };

  const toggleVoiceSession = () => {
    if (voiceSessionActive.current) void stopVoiceSession();
    else void startVoiceSession();
  };
  voiceToggle.current = toggleVoiceSession;
  voiceSpeechEnd.current = () => { void finishVoiceSegment(); };

  const openRun = async (id: string) => {
    if (activeRun.current || voiceSessionActive.current) return;
    try {
      const history = await client.request("task.get", { id });
      if (!history) return;
      const typed = history as AgentRunHistory;
      setConversation(typed.messages);
      setCurrentTaskId(id);
      setLocalError("");
    } catch (reason) { setLocalError(reason instanceof Error ? reason.message : String(reason)); }
  };

  const deleteRun = async (id: string) => {
    if (activeRun.current || voiceSessionActive.current) return;
    try {
      await client.request("task.delete", { id });
      if (currentTaskId === id) { setCurrentTaskId(""); setConversation([]); }
      await refresh();
    } catch (reason) { setLocalError(reason instanceof Error ? reason.message : String(reason)); }
  };

  const removeRule = async (toolName: string) => {
    try { await client.request("permission.rule.remove", { toolName }); await refresh(); }
    catch (reason) { setLocalError(reason instanceof Error ? reason.message : String(reason)); }
  };

  const attachFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const candidates = Array.from(files);
    try {
      const allowed = candidates.filter(file => ["image/png", "image/jpeg", "image/webp"].includes(file.type));
      if (allowed.length !== candidates.length) throw new Error("Choose PNG, JPEG, or WebP images.");
      const existingBytes = attachedImages.reduce((sum, item) => sum + item.size, 0);
      const newBytes = allowed.reduce((sum, file) => sum + file.size, 0);
      if (allowed.some(file => file.size > 4 * 1024 * 1024) || existingBytes + newBytes > 4 * 1024 * 1024) throw new Error("Images for one message must total 4 MiB or less.");
      const next = await Promise.all(allowed.map(async file => ({ name: file.name, size: file.size, image: { mediaType: file.type, data: await fileToBase64(file) } })));
      setAttachedImages(current => [...current, ...next]);
      setLocalError("");
    } catch (reason) { setLocalError(reason instanceof Error ? reason.message : String(reason)); }
  };

  const newChat = () => { if (activeRun.current) return; void stopVoiceSession(); setConversation([]); setAttachedImages([]); setCurrentTaskId(""); setLocalError(""); setStreamingText(""); };

  const compactText = busy ? activeCommand : voiceSessionOn ? voiceDraft.text : input;
  const elapsedLabel = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  const compactRows = Math.min(5, Math.max(1, compactText.split("\n").reduce((count, line) => count + Math.max(1, Math.ceil(line.length / 43)), 0)));
  useEffect(() => {
    const panel = compactPanel.current;
    if (!panel) return;
    const resize = () => onCompactHeightChange(Math.max(116, Math.ceil(panel.getBoundingClientRect().height) + 22));
    const observer = new ResizeObserver(resize);
    observer.observe(panel);
    resize();
    return () => observer.disconnect();
  }, [onCompactHeightChange]);

  return <div className="agent-page">
    <section className="compact-float" ref={compactPanel}>
      <div className="compact-orb-row" title="Drag the logo to move BatonAI" onMouseDown={event => {
        if ((event.target as HTMLElement).closest("button")) return;
        void getCurrentWindow().startDragging().catch(reason => onError(reason instanceof Error ? reason.message : String(reason)));
      }}>
        <span className={`compact-orb ${voiceListening ? "listening" : busy || voiceTranscribing || voiceBusy ? "working" : ""}`} aria-label={voiceListening ? "Listening" : busy || voiceTranscribing ? "BatonAI is working" : "BatonAI ready"}>✦</span>
        <button className="compact-settings" disabled={busy} onClick={onOpenModels} title="Settings" aria-label="Open AI Models">⚙</button>
      </div>
      <div className="compact-command">
        <textarea value={compactText} onChange={event => { setInput(event.target.value); setVoiceTranscript(""); }} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void run(); } }} placeholder={voiceListening ? voiceDraft.phase === "command" ? "Listening… pause to review" : "Listening for your confirmation…" : voiceTranscribing ? "Transcribing locally…" : "Say a command…"} rows={compactRows} disabled={busy || voiceSessionOn || voiceBusy || models.length === 0} aria-label="Command for BatonAI" />
        <div className="compact-command-actions">
          <button className={`compact-action mic ${voiceSessionOn ? "active" : ""}`} onClick={toggleVoiceSession} disabled={!voiceSessionOn && (busy || voiceBusy || models.length === 0)} title={voiceSessionOn ? "Stop voice conversation" : "Start hands-free voice conversation"} aria-label={voiceSessionOn ? "Stop voice conversation" : "Start voice conversation"}>{voiceSessionOn ? "■" : "●"}</button>
          <button className={`compact-action cloud ${allowCloud ? "enabled" : ""}`} onClick={() => setAllowCloud(current => !current)} disabled={busy} title="Allow cloud models for the next task" aria-label={allowCloud ? "Cloud models allowed for next task" : "Cloud models off"}>◇</button>
          {!busy && <button className="compact-action send" onClick={() => void run()} disabled={voiceSessionOn || voiceBusy || !input.trim() || models.length === 0} title="Run command" aria-label="Run command">↑</button>}
        </div>
      </div>
      {busy && <div className="compact-progress" role="status" aria-label="Task progress">
        <span className="compact-progress-dot" aria-hidden="true" />
        <span className="compact-progress-label">{cancelling ? "Stopping…" : progress}</span>
        <time aria-label="Elapsed time">{elapsedLabel}</time>
        <details className="compact-task-menu"><summary aria-label="Task actions" title="Task actions">⋯</summary>
          <button disabled={cancelling} onClick={stopRun}>Stop task (Esc)</button>
        </details>
      </div>}
      {voiceSessionOn && !busy && <div className="voice-dialogue" role="group" aria-label="Review voice command">
        <p role="status">{voiceTranscribing ? "Transcribing locally…" : voiceDraft.phase === "confirm" ? "Confirm this command by voice." : voiceDraft.phase === "revise" ? "What should I change?" : "Listening for a command."}</p>
        {voiceQuestion && <p className="voice-question">Local suggestion: {voiceQuestion}</p>}
        {voiceDraft.heard && voiceDraft.heard !== voiceDraft.text && <p className="voice-heard">Originally heard: {voiceDraft.heard}</p>}
        {voiceEditing ? <>
          <textarea aria-label="Edit recognized command" rows={3} maxLength={4000} value={voiceDraft.text} onChange={event => updateVoiceDraft({ ...voiceDraftRef.current, phase: "confirm", text: event.target.value })} />
          <button onClick={() => void restartVoiceDraft({ ...voiceDraftRef.current, phase: "confirm" })} disabled={!voiceDraft.text.trim()}>Review edited command</button>
        </> : voiceDraft.text && <details className="voice-review-menu">
          <summary aria-label="Voice options">Voice options</summary>
          <p className="voice-reference">{voiceDraftPrompt(voiceDraft)}</p>
          <div className="voice-review-actions">
          <button onClick={() => void confirmVoiceDraft()} disabled={voiceBusy || voiceDraft.phase !== "confirm"}>Yes</button>
          <button onClick={() => void restartVoiceDraft({ ...voiceDraftRef.current, phase: "revise" })} disabled={voiceBusy || voiceDraft.phase === "revise"}>No</button>
          <button onClick={() => void restartVoiceDraft(emptyVoiceDraft())}>Repeat</button>
          <button onClick={() => void restartVoiceDraft(emptyVoiceDraft())}>Cancel</button>
          <button onClick={() => void restartVoiceDraft(voiceDraftRef.current, true)} disabled={voiceBusy}>Edit text</button>
          <button onClick={() => void suggestVoiceCorrection()} disabled={voiceBusy}>Suggest correction locally</button>
          </div>
        </details>}
      </div>}
      {outcome && !localError && !voiceDraft.text && !voiceTranscribing && !input &&
        <div className="compact-outcome" role="status">{outcome}</div>}
      {localError && <div className="compact-error" role="alert">{localError}</div>}
    </section>
    <section className="page-heading agent-heading"><div><div className="eyebrow">PROVIDER-INDEPENDENT EXECUTION</div><h1>Agent</h1><p>Each tool call pauses for your permission unless you saved a rule.</p></div>{busy ? <button className="secondary-button stop-button" disabled={cancelling} onClick={() => { setCancelling(true); activeRun.current?.abort(new Error("Stopped by user")); }}>{cancelling ? "Stopping…" : "■ Stop task"}</button> : <button className="secondary-button" onClick={newChat}>＋ New task</button>}</section>
    {localError && <div className="alert error-alert"><span>!</span><div><strong>Agent stopped</strong><p>{localError}</p></div><button onClick={() => setLocalError("")}>×</button></div>}
    {models.length === 0 && <div className="alert error-alert"><span>!</span><div><strong>No models configured</strong><p>Connect Ollama and add a model to the catalog before starting an agent run.</p></div><button className="text-button" onClick={onOpenModels}>Open AI Models →</button></div>}

    <div className="agent-layout">
      <aside className="agent-rail">
        <section className="panel task-history-panel"><div className="small-panel-heading"><div><div className="eyebrow">LOCAL HISTORY</div><h2>Recent tasks</h2></div><span className="count-pill">{runs.length}</span></div>
          {runs.length === 0 ? <p className="rail-empty">Your saved runs will appear here.</p> : <div className="run-list">{runs.map(item => <div className={`run-item ${currentTaskId === item.id ? "current" : ""}`} key={item.id}><button onClick={() => openRun(item.id)}><strong>{item.taskKind ?? "General task"}</strong><span>{new Date(item.createdAt).toLocaleString()}</span><small>{item.modelId ?? item.status} · {item.status}</small></button><button className="run-delete" title="Delete task history" onClick={() => deleteRun(item.id)}>×</button></div>)}</div>}
        </section>
        <section className="panel permission-rules-panel"><div className="small-panel-heading"><div><div className="eyebrow">PERSISTED PERMISSIONS</div><h2>Tool rules</h2></div><span className="count-pill">{rules.length}</span></div>
          {rules.length === 0 ? <p className="rail-empty">No persistent rules. Tools will ask every time.</p> : rules.map(rule => <div className="permission-rule" key={rule.toolName}><div><strong>{rule.toolName}</strong><small className={rule.effect}>{rule.effect === "allow" ? "Always allowed" : rule.effect === "deny" ? "Always denied" : "Ask each time"}</small></div><button className="text-button danger" onClick={() => removeRule(rule.toolName)}>Reset</button></div>)}
        </section>
      </aside>

      <section className="panel chat-panel">
        <div className="chat-toolbar"><div><span className="status-dot" /> Agent engine ready</div><div className="chat-controls"><label>Task<select value={task} onChange={event => setTask(event.target.value as TaskKind)}><option value="general">General</option><option value="simple">Simple</option><option value="coding">Coding</option><option value="planning">Planning</option><option value="vision">Vision</option><option value="private">Private</option></select></label><label>Model<select value={preferredModelId} onChange={event => onPreferredModelChange(event.target.value)}><option value="">Automatic</option>{models.map(model => <option value={`${model.provider}:${model.id}`} key={`${model.provider}:${model.id}`}>{model.displayName ?? model.id}</option>)}</select></label></div></div>

        <div className="chat-messages">
          {messages.filter(isVisibleMessage).length === 0 && !busy ? <div className="chat-empty"><span className="chat-empty-mark">✳</span><h2>What should BatonAI do?</h2><p>Ask for a task. BatonAI will use the configured model and request permission before each tool action.</p><div className="starter-prompts"><button onClick={() => setInput("Open https://example.com and summarize the page")}>Read a web page <span>↗</span></button><button onClick={() => setInput("Help me plan the steps for this task: ")}>Plan a task <span>→</span></button></div></div> : messages.filter(isVisibleMessage).map((message, index) => message.role === "tool" ? <details className="tool-result" key={`${index}-${message.name}`}><summary><span className="tool-chip">TOOL</span>{message.name ?? "Tool result"}</summary><pre>{message.content}</pre></details> : <div className={`chat-message ${message.role}`} key={index}><div className="message-avatar">{message.role === "user" ? "Y" : "B"}</div><div><div className="message-author">{message.role === "user" ? message.name ?? "You" : "BatonAI"}</div>{message.content && <p>{message.content}</p>}{message.images?.map((image, imageIndex) => <img className="message-image" key={`${index}-image-${imageIndex}`} src={`data:${image.mediaType};base64,${image.data}`} alt={`Attached image ${imageIndex + 1}`} />)}</div></div>)}
          {busy && streamingText && <div className="chat-message assistant streaming-message"><div className="message-avatar">B</div><div><div className="message-author">BatonAI</div><p>{streamingText}</p></div></div>}
          {busy && <div className="thinking-row"><span className="thinking-dots"><i /><i /><i /></span><span>{cancelling ? "Stopping…" : progress} · {elapsedLabel}</span></div>}
          <div className="chat-end" />
        </div>

        <div className="chat-composer">
          {(voiceSessionOn || voiceListening || voiceBusy) && <div className="voice-session-status"><span className="voice-live-dot" /><strong>{voiceTranscribing ? "Local transcription" : voiceSessionOn ? "Voice confirmation active" : "Listening"}</strong><span>{voiceTranscript || voiceDraftPrompt(voiceDraft)}</span></div>}
          {attachedImages.length > 0 && <div className="attachment-list">{attachedImages.map((item, index) => <div className="attachment-chip" key={`${item.name}-${index}`}><img src={`data:${item.image.mediaType};base64,${item.image.data}`} alt="" /><span>{item.name}</span><button onClick={() => setAttachedImages(current => current.filter((_, itemIndex) => itemIndex !== index))} title={`Remove ${item.name}`}>×</button></div>)}</div>}
          <textarea value={input} onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void run(); } }} placeholder="Message BatonAI…" rows={2} disabled={busy || voiceSessionOn || voiceBusy || models.length === 0} />
          <div className="composer-bottom"><div className="composer-actions"><label className="attach-button">＋ Image<input type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={event => { void attachFiles(event.target.files); event.target.value = ""; }} disabled={busy || voiceSessionOn || voiceBusy || models.length === 0} /></label><button className={`voice-session-button ${voiceSessionOn ? "active" : ""}`} onClick={toggleVoiceSession} disabled={!voiceSessionOn && (busy || voiceBusy || models.length === 0)} aria-pressed={voiceSessionOn}>{voiceBusy ? voiceTranscribing ? "Transcribing…" : "Starting…" : voiceSessionOn ? "■ Stop voice conversation" : "🎙 Start voice conversation"}</button><div className="privacy-controls"><label className="toggle-label"><input type="checkbox" checked={privateData || task === "private"} onChange={event => { setPrivateData(event.target.checked); if (event.target.checked) setAllowCloud(false); }} disabled={task === "private"} /><span className="toggle-track" /><span>Keep this task local</span></label><label className="toggle-label cloud-toggle"><input type="checkbox" checked={allowCloud} onChange={event => setAllowCloud(event.target.checked)} disabled={privateData || task === "private"} /><span className="toggle-track" /><span>Allow cloud models</span></label></div></div><button className="send-button" onClick={() => void run()} disabled={busy || voiceSessionOn || voiceBusy || (!input.trim() && attachedImages.length === 0) || models.length === 0} title="Run task">{busy ? "…" : "↑"}</button></div>
        </div>
        <div className="chat-footnote">Your selected model is used directly, including cloud models. Private tasks stay pinned to a verified loopback model.</div>
      </section>
    </div>
  </div>;
}

function progressLabel(phase: AgentProgressPhase, tool?: string): string {
  const action = tool ? tool.replace(/^desktop_browser_/, "browser ").replace(/^desktop_/, "").replaceAll("_", " ") : "action";
  switch (phase) {
    case "model": return "Waiting for model";
    case "prepare": return `Preparing ${action}`;
    case "approval": return `Checking permission · ${action}`;
    case "execute": return `Running ${action}`;
    case "observe": return `Checking result · ${action}`;
    case "verify": return "Verifying result";
  }
}

function isVisibleMessage(message: ChatMessage): boolean {
  return message.role !== "system" && (message.role === "tool" || Boolean(message.content.trim()) || Boolean(message.images?.length));
}

function restoreLocalImages(resultMessages: ChatMessage[], originalMessages: ChatMessage[]): ChatMessage[] {
  let originalCursor = 0;
  return resultMessages.map(message => {
    const matchIndex = originalMessages.findIndex((candidate, index) => index >= originalCursor && sameMessage(message, candidate));
    if (matchIndex < 0) return message;
    originalCursor = matchIndex + 1;
    const original = originalMessages[matchIndex]!;
    return original.images?.length ? { ...message, content: original.content, images: original.images, ...(original.name ? { name: original.name } : {}) } : message;
  });
}

function sameMessage(left: ChatMessage, right: ChatMessage): boolean {
  const sameContent = left.content === right.content || Boolean(right.images?.length && left.content.startsWith(right.content) && left.content.includes("[An earlier image was omitted from this model request"));
  return left.role === right.role && sameContent && left.name === right.name && left.toolCallId === right.toolCallId;
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunkSize = 32 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  return btoa(binary);
}
