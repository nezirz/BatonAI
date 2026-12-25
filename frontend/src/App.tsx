import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { currentMonitor, getCurrentWindow, LogicalPosition, LogicalSize } from "@tauri-apps/api/window";
import { ModelManagementBridgeClient, type BridgePermissionRequest } from "../../src/bridge/management-bridge-client.js";
import type { ManagedProviderConfig, ModelManagerSnapshot } from "../../src/models/model-manager.js";
import type { ChatMessage, ModelCapabilities, ProviderKind } from "../../src/providers/base/types.js";
import type { ModelSmokeCheckResult } from "../../src/models/model-management-service.js";
import type { RoutableModel } from "../../src/router/model-router.js";
import { AgentView } from "./AgentView.js";

const providerChoices: Array<{ kind: ProviderKind; label: string; sub: string; defaultUrl: string }> = [
  { kind: "ollama", label: "Ollama", sub: "Local inference", defaultUrl: "http://127.0.0.1:11434" },
  { kind: "anthropic", label: "Anthropic", sub: "Claude models", defaultUrl: "https://api.anthropic.com/v1" },
  { kind: "openai", label: "OpenAI", sub: "GPT models", defaultUrl: "https://api.openai.com/v1" },
  { kind: "compatible", label: "OpenAI compatible", sub: "LM Studio, vLLM, and others", defaultUrl: "http://127.0.0.1:1234/v1" }
];

interface BridgeInfo { url: string; token: string }

export function App() {
  const [client, setClient] = useState<ModelManagementBridgeClient>();
  const [snapshot, setSnapshot] = useState<ModelManagerSnapshot<RoutableModel>>({ models: [], providers: [] });
  const [settings, setSettings] = useState<ManagedProviderConfig[]>([]);
  const [discoveries, setDiscoveries] = useState<Record<string, string[]>>({});
  const [selectedProvider, setSelectedProvider] = useState<ProviderKind>("ollama");
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:11434");
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState("");
  const [contextWindow, setContextWindow] = useState("");
  const [capabilities, setCapabilities] = useState<ModelCapabilities>({ vision: false, tools: false, streaming: false });
  const [local, setLocal] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [checkingModel, setCheckingModel] = useState("");
  const [modelChecks, setModelChecks] = useState<Record<string, ModelSmokeCheckResult>>({});
  const [activeView, setActiveView] = useState<"models" | "agent">("models");
  const [showAdvancedSettings, setShowAdvancedSettings] = useState(false);
  const [preferredModelId, setPreferredModelId] = useState(() => window.localStorage.getItem("batonai.preferredModel") ?? "");
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const [compactHeight, setCompactHeight] = useState(114);
  const [agentConversation, setAgentConversation] = useState<ChatMessage[]>([]);
  const [pendingApproval, setPendingApproval] = useState<BridgePermissionRequest>();
  const initialViewChosen = useRef(false);

  const providerSettings = useMemo(() => new Map(settings.map(item => [item.kind, item] as const)), [settings]);
  const providerStates = useMemo(() => new Map(snapshot.providers.map(item => [item.provider, item] as const)), [snapshot.providers]);
  const hasLocalModel = snapshot.models.some(model => model.local);

  const refresh = useCallback(async (rpc: ModelManagementBridgeClient) => {
    const [nextSnapshot, nextSettings] = await Promise.all([
      rpc.request("snapshot.get", undefined),
      rpc.request("provider.list", undefined)
    ]);
    setSnapshot(nextSnapshot);
    setSettings(nextSettings);
    setDiscoveries(Object.fromEntries(nextSnapshot.providers.map(item => [item.provider, item.availableModelIds])));
    setSnapshotLoaded(true);
  }, []);

  useEffect(() => {
    let active = true;
    let rpc: ModelManagementBridgeClient | undefined;
    let detachPermissionListener: () => void = () => {};
    let detachPermissionCancelledListener: () => void = () => {};
    const start = async () => {
      try {
        const bridge = await invoke<BridgeInfo>("start_management_bridge");
        rpc = await ModelManagementBridgeClient.connect(bridge.url, bridge.token);
        if (!active) { rpc.close(); return; }
        setClient(rpc);
        detachPermissionListener = rpc.onPermissionRequest(setPendingApproval);
        detachPermissionCancelledListener = rpc.onPermissionCancelled(requestId => setPendingApproval(current => current?.requestId === requestId ? undefined : current));
        await refresh(rpc);
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      }
    };
    void start();
    return () => {
      active = false;
      detachPermissionListener();
      detachPermissionCancelledListener();
      rpc?.close();
      void invoke("stop_management_bridge").catch(() => undefined);
    };
  }, [refresh]);

  useEffect(() => {
    if (!snapshotLoaded || initialViewChosen.current) return;
    initialViewChosen.current = true;
    if (snapshot.models.length > 0) setActiveView("agent");
  }, [snapshotLoaded, snapshot.models.length, initialViewChosen]);

  useEffect(() => {
    if (!snapshotLoaded || !preferredModelId || snapshot.models.some(model => `${model.provider}:${model.id}` === preferredModelId)) return;
    setPreferredModelId("");
    window.localStorage.removeItem("batonai.preferredModel");
  }, [preferredModelId, snapshot.models, snapshotLoaded]);

  const chooseModel = (modelIdToSelect: string) => {
    setPreferredModelId(modelIdToSelect);
    if (modelIdToSelect) window.localStorage.setItem("batonai.preferredModel", modelIdToSelect);
    else window.localStorage.removeItem("batonai.preferredModel");
  };

  useEffect(() => {
    if (!snapshotLoaded) return;
    const compact = activeView === "agent" && snapshot.models.length > 0;
    const simpleSettings = activeView === "models" && !showAdvancedSettings;
    const approvalOpen = Boolean(pendingApproval);
    const window = getCurrentWindow();
    void (async () => {
      try {
        await window.setResizable(!compact || approvalOpen);
        await window.setDecorations(!compact);
        await window.setAlwaysOnTop(compact);
        await window.setSize(compact ? approvalOpen ? new LogicalSize(720, 520) : new LogicalSize(390, compactHeight) : simpleSettings ? new LogicalSize(760, 520) : new LogicalSize(1180, 780));
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    })();
  }, [activeView, compactHeight, pendingApproval, showAdvancedSettings, snapshot.models.length, snapshotLoaded]);

  useEffect(() => {
    if (!snapshotLoaded) return;
    const compact = activeView === "agent" && snapshot.models.length > 0;
    const width = pendingApproval ? 720 : 390;
    const window = getCurrentWindow();
    void (async () => {
      try {
        if (compact) {
          const monitor = await currentMonitor();
          if (monitor) {
            const scale = monitor.scaleFactor;
            await window.setPosition(new LogicalPosition(Math.max(8, (monitor.size.width / scale - width) / 2), 40));
          } else await window.center();
        } else await window.center();
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    })();
  }, [activeView, pendingApproval, showAdvancedSettings, snapshot.models.length, snapshotLoaded]);

  const updateProvider = (kind: ProviderKind) => {
    setSelectedProvider(kind);
    const saved = providerSettings.get(kind);
    const choice = providerChoices.find(item => item.kind === kind)!;
    setBaseUrl(saved?.baseUrl ?? choice.defaultUrl);
    setApiKey("");
    setLocal(kind === "ollama" || (kind === "compatible" && isLoopback(saved?.baseUrl ?? choice.defaultUrl)));
  };

  const prepareOpenRouter = () => {
    setSelectedProvider("compatible");
    setBaseUrl("https://openrouter.ai/api/v1");
    setApiKey("");
    setModelId("openrouter/free");
    setContextWindow("");
    setCapabilities({ vision: true, tools: true, streaming: true });
    setLocal(false);
    setError("");
    setNotice("OpenRouter free preset selected. Enter your API key, save settings, then add the model. Nothing has been saved yet.");
    setShowAdvancedSettings(true);
  };

  const selectCatalogModel = (id: string) => {
    setModelId(id);
    const discovered = providerStates.get(selectedProvider)?.availableModels?.find(model => model.id === id);
    if (discovered) {
      setCapabilities({ vision: discovered.capabilities.vision ?? false, tools: discovered.capabilities.tools ?? false, streaming: discovered.capabilities.streaming ?? false });
      setContextWindow(discovered.capabilities.contextWindow ? String(discovered.capabilities.contextWindow) : "");
    }
  };

  const saveProvider = async () => {
    if (!client) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await client.request("provider.save", { kind: selectedProvider, baseUrl: baseUrl.trim() });
      if (apiKey.trim()) await client.request("credential.save", { provider: selectedProvider, value: apiKey.trim() });
      setApiKey("");
      await refresh(client);
      setNotice(`${providerChoices.find(item => item.kind === selectedProvider)?.label} settings saved.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  const checkProvider = async (kind: ProviderKind) => {
    if (!client) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await client.request("provider.check", { provider: kind });
      setSnapshot(current => ({ ...current, providers: [...current.providers.filter(item => item.provider !== kind), result] }));
      setDiscoveries(current => ({ ...current, [kind]: result.availableModelIds }));
      setSelectedProvider(kind);
      if (result.availableModelIds[0]) {
        const id = modelId || result.availableModelIds[0];
        setModelId(id);
        const discovered = result.availableModels?.find(model => model.id === id);
        if (discovered) {
          setCapabilities({ vision: discovered.capabilities.vision ?? false, tools: discovered.capabilities.tools ?? false, streaming: discovered.capabilities.streaming ?? false });
          setContextWindow(discovered.capabilities.contextWindow ? String(discovered.capabilities.contextWindow) : "");
        }
      }
      setNotice(result.status === "connected" ? `Found ${result.availableModelIds.length} model(s).` : result.error ?? "Provider unavailable.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  const connectLocalOllama = async () => {
    if (!client) return;
    const endpoint = providerSettings.get("ollama")?.baseUrl ?? "http://127.0.0.1:11434";
    setBusy(true); setError(""); setNotice("");
    try {
      await client.request("provider.save", { kind: "ollama", baseUrl: endpoint });
      const result = await client.request("provider.check", { provider: "ollama" });
      setSettings(current => [...current.filter(item => item.kind !== "ollama"), { kind: "ollama", baseUrl: endpoint }]);
      setSnapshot(current => ({ ...current, providers: [...current.providers.filter(item => item.provider !== "ollama"), result] }));
      setDiscoveries(current => ({ ...current, ollama: result.availableModelIds }));
      setSelectedProvider("ollama"); setBaseUrl(endpoint); setLocal(isLoopback(endpoint));
      const modelIdToSelect = result.availableModelIds.includes("inkling-2-mini:latest") ? "inkling-2-mini:latest" : result.availableModelIds[0];
      if (modelIdToSelect) {
        setModelId(modelIdToSelect);
        const discovered = result.availableModels?.find(model => model.id === modelIdToSelect);
        if (discovered) {
          setCapabilities({ vision: discovered.capabilities.vision ?? false, tools: discovered.capabilities.tools ?? false, streaming: discovered.capabilities.streaming ?? false });
          setContextWindow(discovered.capabilities.contextWindow ? String(discovered.capabilities.contextWindow) : "");
        }
      }
      if (result.status === "connected") setNotice(`Connected to Ollama. Found ${result.availableModelIds.length} model(s)${modelIdToSelect ? `; selected ${modelIdToSelect}` : ""}.`);
      else setError(result.error ?? "Ollama is not available at this endpoint.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  const saveModel = async () => {
    if (!client || !modelId.trim()) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const model: RoutableModel = {
        id: modelId.trim(), provider: selectedProvider, local,
        capabilities: { ...capabilities, contextWindow: contextWindow ? Number(contextWindow) : undefined },
        priority: 0
      };
      await client.request("model.save", model);
      setModelChecks(current => { const next = { ...current }; delete next[`${model.provider}:${model.id}`]; return next; });
      await refresh(client);
      setNotice(`Added ${model.id} to the model catalog.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  const checkModel = async (provider: ProviderKind, id: string) => {
    if (!client) return;
    const key = `${provider}:${id}`;
    setCheckingModel(key); setError(""); setNotice("");
    try {
      const result = await client.request("model.check", { provider, id });
      setModelChecks(current => ({ ...current, [key]: result }));
      setNotice(`Model check finished for ${id}; inspect the results in its catalog row.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setCheckingModel(""); }
  };

  const removeModel = async (provider: ProviderKind, id: string) => {
    if (!client) return;
    setBusy(true); setError("");
    try { await client.request("model.remove", { provider, id }); setModelChecks(current => { const next = { ...current }; delete next[`${provider}:${id}`]; return next; }); await refresh(client); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  const removeProvider = async (kind: ProviderKind) => {
    if (!client) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await client.request("provider.remove", { provider: kind });
      await refresh(client);
      setNotice("Provider and its unused Keychain credential were removed.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  const removeCredential = async () => {
    if (!client) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await client.request("credential.remove", { provider: selectedProvider });
      setNotice("Credential removed from macOS Keychain.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  const selectedChoice = providerChoices.find(item => item.kind === selectedProvider)!;
  const isConfigured = providerSettings.has(selectedProvider);

  return <div className={`app-shell ${activeView === "agent" && snapshot.models.length > 0 ? "compact-agent" : ""} ${activeView === "models" && !showAdvancedSettings ? "simple-settings" : ""}`}>
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark">B</span><span>Baton<span className="brand-light">AI</span></span></div>
      <div className="sidebar-label">WORKSPACE</div>
      <button className={`nav-item ${activeView === "models" ? "active" : ""}`} onClick={() => setActiveView("models")}><span className="nav-icon">✳</span> AI Models</button>
      <button className={`nav-item ${activeView === "agent" ? "active" : ""}`} onClick={() => setActiveView("agent")}><span className="nav-icon">◉</span> Agent</button>
      <div className="sidebar-footer"><span className="status-dot" /> Local-first runtime <span className="version">0.1</span></div>
    </aside>

    <main className="main-content">
      <header className="topbar"><div><span className="breadcrumb">Settings</span><span className="crumb-slash">/</span><strong>AI Models</strong></div><div className="topbar-right"><span className="privacy-pill"><span className="status-dot" /> Cloud use requires permission</span><span className="avatar">B</span></div></header>
      {activeView === "agent" ? (client ? <AgentView client={client} models={snapshot.models} preferredModelId={preferredModelId} onPreferredModelChange={chooseModel} onError={setError} onOpenModels={() => { setShowAdvancedSettings(false); setActiveView("models"); }} onCompactHeightChange={setCompactHeight} initialMessages={agentConversation} onMessagesChange={setAgentConversation} /> : <div className="page-wrap"><div className="empty-state">Connecting to the BatonAI runtime…</div></div>) : <div className={`page-wrap ${showAdvancedSettings ? "advanced-models" : "simple-models"}`}>
        <section className="simple-model-home">
          <header className="simple-home-heading"><div><div className="eyebrow">BATONAI SETUP</div><h1>AI Models</h1><p>Choose which model BatonAI uses for your tasks.</p></div><button className="secondary-button" onClick={() => setShowAdvancedSettings(true)}>More settings <span>↗</span></button></header>
          {error && <div className="alert error-alert"><span>!</span><div><strong>Needs attention</strong><p>{error}</p></div><button onClick={() => setError("")}>×</button></div>}
          {notice && <div className="alert success-alert"><span>✓</span><div><strong>Ready</strong><p>{notice}</p></div><button onClick={() => setNotice("")}>×</button></div>}
          {snapshot.models.length === 0 ? <section className="simple-setup-card">
            <div className="simple-setup-top"><div className={`simple-provider-mark ${providerStates.get("ollama")?.status === "connected" ? "connected" : ""}`}>◉</div><div><strong>Local model</strong><small>{providerStates.get("ollama")?.status === "connected" ? `${providerStates.get("ollama")?.availableModelIds.length ?? 0} Ollama model(s) found` : "Connect to Ollama on this Mac"}</small></div><button className="primary-button" onClick={() => void connectLocalOllama()} disabled={!client || busy}>{busy ? "Connecting…" : providerStates.get("ollama")?.status === "connected" ? "Refresh" : "Connect"}</button></div>
            {providerSettings.has("ollama") && <div className="simple-add-model"><label htmlFor="simple-model-choice">Installed Ollama model</label><div className="simple-model-add-row"><input id="simple-model-choice" className="text-input" list="simple-discovered-models" value={modelId} onChange={event => selectCatalogModel(event.target.value)} placeholder="Choose an installed model" /><datalist id="simple-discovered-models">{(discoveries.ollama ?? []).map(id => <option key={id} value={id} />)}</datalist><button className="primary-button" onClick={() => void saveModel()} disabled={!client || busy || !modelId.trim()}>Add model</button></div></div>}
          </section> : <section className="simple-current-config">
            <div className="simple-current-heading"><div><div className="eyebrow">CURRENT CONFIGURATION</div><h2>{snapshot.models.length} model{snapshot.models.length === 1 ? "" : "s"}</h2></div><button className="primary-button" onClick={() => setActiveView("agent")}>Use BatonAI →</button></div>
            <label className="simple-selection-label" htmlFor="preferred-model">Default model</label><select id="preferred-model" className="text-input simple-model-select" value={preferredModelId} onChange={event => chooseModel(event.target.value)}><option value="">Automatic selection</option>{snapshot.models.map(model => <option value={`${model.provider}:${model.id}`} key={`${model.provider}:${model.id}`}>{model.displayName ?? model.id} · {providerChoices.find(choice => choice.kind === model.provider)?.label}</option>)}</select>
            <div className="simple-config-list">{snapshot.models.map(model => <div className="simple-config-row" key={`${model.provider}:${model.id}`}><span className="simple-model-dot" /><div className="simple-config-name"><strong>{model.displayName ?? model.id}</strong><small>{providerChoices.find(choice => choice.kind === model.provider)?.label} · {model.local ? "Local" : "Cloud"}</small></div><span className="simple-config-capabilities">{model.capabilities.tools ? "Tools" : "Chat"}{model.capabilities.vision ? " · Vision" : ""}</span><button className="icon-button" title={`Remove ${model.id}`} onClick={() => void removeModel(model.provider, model.id)} disabled={busy}>×</button></div>)}</div>
          </section>}
          <button className="secondary-button" onClick={prepareOpenRouter} disabled={!client || busy}>Try OpenRouter free</button>
        </section>
        <div className="advanced-model-controls">
          <button className="simple-back-button" onClick={() => setShowAdvancedSettings(false)}>← Basic model view</button>
        <section className="page-heading"><div><div className="eyebrow">MODEL CONTROL CENTER</div><h1>AI Models</h1><p>Connect providers, discover available models, and set capabilities for BatonAI routing.</p></div><button className="secondary-button" onClick={() => client && refresh(client)} disabled={!client || busy}><span className="refresh-icon">↻</span> Refresh status</button></section>

        {error && <div className="alert error-alert"><span>!</span><div><strong>Action failed</strong><p>{error}</p></div><button onClick={() => setError("")}>×</button></div>}
        {notice && <div className="alert success-alert"><span>✓</span><div><strong>Done</strong><p>{notice}</p></div><button onClick={() => setNotice("")}>×</button></div>}

        {!hasLocalModel && <section className="setup-panel" aria-labelledby="setup-title">
          <div className="setup-copy"><div className="eyebrow">FIRST RUN</div><h2 id="setup-title">Get BatonAI ready</h2><p>Start with a local Ollama model. Cloud providers are optional and are only used when you enable them for a task.</p></div>
          <div className="setup-steps">
            <button className="setup-step" onClick={() => void connectLocalOllama()} disabled={!client || busy}>
              <span className={`setup-step-number ${providerStates.get("ollama")?.status === "connected" ? "complete" : ""}`}>{providerStates.get("ollama")?.status === "connected" ? "✓" : "1"}</span><span><strong>{busy ? "Checking Ollama…" : providerStates.get("ollama")?.status === "connected" ? "Ollama is connected" : "Connect Ollama"}</strong><small>Save the local endpoint and discover installed models.</small></span><span className="setup-arrow">→</span>
            </button>
            <button className="setup-step" onClick={() => { updateProvider(providerSettings.has("ollama") ? "ollama" : selectedProvider); document.getElementById("model-catalog-form")?.scrollIntoView({ behavior: "smooth", block: "center" }); }}>
              <span className="setup-step-number">2</span><span><strong>Add a local model</strong><small>Choose a discovered model and confirm its context and capabilities.</small></span><span className="setup-arrow">→</span>
            </button>
            <button className="setup-step" onClick={() => setActiveView("agent")}>
              <span className="setup-step-number">3</span><span><strong>Run your first task</strong><small>Cloud use stays off unless you enable it in the Agent screen.</small></span><span className="setup-arrow">→</span>
            </button>
          </div>
          <div className="setup-footnote"><strong>Desktop automation is optional.</strong> On macOS, grant Accessibility, Automation, and Screen Recording permissions in System Settings when you first use desktop tools. Browser and chat features do not need those permissions. Optional cloud provider keys can be added below and are stored in Keychain.</div>
        </section>}

        <section className="panel">
          <div className="panel-heading"><div><div className="eyebrow">OPTIONAL CLOUD TEST</div><h2>OpenRouter free models</h2></div><button className="secondary-button" onClick={prepareOpenRouter} disabled={!client || busy}>Try OpenRouter free</button></div>
          <p className="capability-note">Use openrouter/free to try available free models with chat, tools, and vision. Availability and rate limits vary. Your prompts and any included images are sent to OpenRouter and its selected provider only when you allow cloud use for a task; model checks send synthetic samples.</p>
          <p className="field-help">Create a key at <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">OpenRouter API keys</a>. The preset only fills the forms below. Save settings, add the model, then run its check. It does not change your default model or enable cloud use.</p>
          {providerSettings.has("compatible") && <p className="capability-note">Saving replaces the existing OpenAI-compatible endpoint and, if entered, its Keychain key. Existing compatible models share this connection; do not save over a connection you still need.</p>}
        </section>

        <section className="provider-grid" aria-label="Providers">
          {providerChoices.map(choice => {
            const status = providerStates.get(choice.kind);
            const configured = providerSettings.has(choice.kind);
            return <article className={`provider-card ${selectedProvider === choice.kind ? "selected" : ""}`} key={choice.kind} onClick={() => updateProvider(choice.kind)}>
              <div className="card-top"><div className={`provider-logo logo-${choice.kind}`}>{choice.kind === "ollama" ? "◉" : choice.kind === "anthropic" ? "A" : choice.kind === "openai" ? "✳" : "⌘"}</div><span className={`connection-state ${status?.status ?? "not-configured"}`}><span className="state-dot" />{status?.status === "connected" ? "Connected" : status?.status === "unavailable" ? "Unavailable" : configured ? "Not checked" : "Not configured"}</span></div>
              <h3>{choice.label}</h3><p className="provider-subtitle">{choice.sub}</p>
              <div className="card-bottom"><span>{status?.availableModelIds.length ?? 0} models discovered</span><span className="arrow">↗</span></div>
            </article>;
          })}
        </section>

        <div className="content-grid">
          <section className="panel provider-panel" id="provider-connection">
            <div className="panel-heading"><div><div className="eyebrow">CONNECTION</div><h2>{selectedChoice.label}</h2></div><span className="panel-index">01</span></div>
            <label className="field-label">Base URL</label><input className="text-input" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder={selectedChoice.defaultUrl} />
            <div className="field-help">Requests go directly to this endpoint from your device.</div>
            {selectedProvider !== "ollama" && <><label className="field-label key-label">API key <span>Stored in macOS Keychain</span></label><div className="key-row"><input className="text-input" type="password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={isConfigured ? "Enter a new key to replace the saved key" : "Paste API key"} autoComplete="new-password" />{isConfigured && <button className="text-button danger" onClick={removeCredential} disabled={busy}>Clear</button>}</div></>}
            <div className="button-row"><button className="primary-button" onClick={saveProvider} disabled={!client || busy}>{busy ? "Working…" : "Save settings"}</button><button className="secondary-button" onClick={() => checkProvider(selectedProvider)} disabled={!client || busy || !isConfigured}>Test connection</button>{isConfigured && <button className="text-button danger" onClick={() => removeProvider(selectedProvider)} disabled={busy}>Remove</button>}</div>
            {providerStates.get(selectedProvider)?.error && <div className="inline-error">{providerStates.get(selectedProvider)?.error}</div>}
          </section>

          <section className="panel model-form-panel" id="model-catalog-form">
            <div className="panel-heading"><div><div className="eyebrow">CATALOG</div><h2>Add a model</h2></div><span className="panel-index">02</span></div>
            <label className="field-label">Provider</label><select className="text-input" value={selectedProvider} onChange={event => updateProvider(event.target.value as ProviderKind)}>{providerChoices.filter(choice => providerSettings.has(choice.kind)).map(choice => <option value={choice.kind} key={choice.kind}>{choice.label}</option>)}</select>
            <label className="field-label">Model name</label><input className="text-input" list="discovered-models" value={modelId} onChange={event => selectCatalogModel(event.target.value)} placeholder="Select a discovered model or enter its ID" /><datalist id="discovered-models">{(discoveries[selectedProvider] ?? []).map(id => <option key={id} value={id} />)}</datalist>
            <div className="form-row"><div><label className="field-label">Context window <span className="optional-label">optional</span></label><input className="text-input" type="number" min="1" value={contextWindow} placeholder="Unknown" onChange={event => setContextWindow(event.target.value)} /></div><label className="local-check"><input type="checkbox" checked={local} onChange={event => setLocal(event.target.checked)} /> Local endpoint</label></div>
            <p className="capability-note">Detected provider metadata is prefilled when available. Review it before saving; unknown capabilities stay off.</p>
            <div className="capability-list"><Capability label="Vision" checked={capabilities.vision} onChange={value => setCapabilities(current => ({ ...current, vision: value }))} /><Capability label="Tool calling" checked={capabilities.tools} onChange={value => setCapabilities(current => ({ ...current, tools: value }))} /><Capability label="Streaming" checked={capabilities.streaming} onChange={value => setCapabilities(current => ({ ...current, streaming: value }))} /></div>
            <button className="primary-button full-button" onClick={saveModel} disabled={!client || busy || !isConfigured || !modelId.trim()}>Add to model catalog <span>→</span></button>
          </section>
        </div>

        <section className="panel catalog-panel">
          <div className="panel-heading catalog-heading"><div><div className="eyebrow">ROUTING INVENTORY</div><h2>Configured models <span className="count-pill">{snapshot.models.length}</span></h2></div><div className="catalog-hint"><span className="shield-icon">◇</span> Cloud tasks need per-run permission · Checks send synthetic samples to the selected provider</div></div>
          {snapshot.models.length === 0 ? <div className="empty-state"><div className="empty-icon">◈</div><strong>No models in your catalog yet</strong><p>Connect a provider, check its model list, then add a model with verified capabilities.</p></div> : <div className="table-wrap"><table><thead><tr><th>MODEL</th><th>PROVIDER</th><th>CONTEXT</th><th>VISION</th><th>TOOLS</th><th>STREAM</th><th>DATA ROUTE</th><th>MODEL CHECK</th><th></th></tr></thead><tbody>{snapshot.models.map(model => {
            const key = `${model.provider}:${model.id}`;
            const result = modelChecks[key];
            return <tr key={key}><td><div className="model-name"><span className={`mini-provider mini-${model.provider}`}>{providerChoices.find(choice => choice.kind === model.provider)?.label.slice(0, 1)}</span><strong>{model.displayName ?? model.id}</strong><small>{model.id}</small></div></td><td>{providerChoices.find(choice => choice.kind === model.provider)?.label}</td><td>{formatContextWindow(model.capabilities.contextWindow)}</td><td><BooleanTag value={model.capabilities.vision} /></td><td><BooleanTag value={model.capabilities.tools} /></td><td><BooleanTag value={model.capabilities.streaming} /></td><td><span className={`route-tag ${model.local ? "route-local" : "route-cloud"}`}><span className="state-dot" />{model.local ? "Local" : "Cloud"}</span></td><td><div className="model-check"><button className="secondary-button model-check-button" title="Sends synthetic check prompts to this provider; no conversation data is included." onClick={() => void checkModel(model.provider, model.id)} disabled={!client || busy || Boolean(checkingModel)}>{checkingModel === key ? "Checking…" : "Run check"}</button>{result && <div className="model-check-results">{result.checks.map(check => <span className={`model-check-${check.status}`} key={check.name}>{check.name}: {check.status} · {check.detail}</span>)}</div>}</div></td><td><button className="icon-button" title="Remove model" onClick={() => removeModel(model.provider, model.id)} disabled={busy}>×</button></td></tr>;
          })}</tbody></table></div>}
        </section>
        <footer className="page-footer"><span><span className="status-dot" /> BatonAI agent engine</span><span>Provider independent · Local-first</span></footer>
        </div>
      </div>
      }
    </main>
    {pendingApproval && client && <ToolPermissionDialog request={pendingApproval} client={client} onClose={() => setPendingApproval(undefined)} onError={setError} />}
  </div>;
}

function Capability({ label, checked, onChange }: { label: string; checked: boolean; onChange(value: boolean): void }) {
  return <label className="capability"><input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} /><span className="cap-check">{checked ? "✓" : ""}</span>{label}</label>;
}

function BooleanTag({ value }: { value: boolean }) { return <span className={`boolean-tag ${value ? "yes" : "no"}`}>{value ? "Yes" : "No"}</span>; }

function formatContextWindow(value?: number): string { if (!value) return "—"; return value < 1000 ? String(value) : `${Math.round(value / 1000)}K`; }

function isLoopback(endpoint: string) {
  try { const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, "").toLowerCase(); return host === "localhost" || host === "::1" || host.startsWith("127."); }
  catch { return false; }
}

function ToolPermissionDialog({ request, client, onClose, onError }: { request: BridgePermissionRequest; client: ModelManagementBridgeClient; onClose(): void; onError(message: string): void }) {
  const respond = (allowed: boolean, remember?: "allow" | "deny") => {
    try { client.respondPermission(request.requestId, allowed, remember); onClose(); }
    catch (reason) { onError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const perCommandApproval = request.toolName === "desktop_terminal_run";
  return <div className="permission-backdrop"><section className="permission-dialog" role="dialog" aria-modal="true" aria-labelledby="permission-title">
    <div className="permission-dialog-icon">⌁</div><div className="eyebrow">TOOL PERMISSION</div><h2 id="permission-title">Allow this action?</h2>
    <p className="permission-copy"><strong>BatonAI</strong> wants to run <code>{request.toolName}</code>. Review the request before continuing.</p>
    <pre className="permission-input">{formatPermissionInput(request.toolName, request.input)}</pre>
    <div className="permission-actions"><button className="text-button danger" onClick={() => respond(false)}>Deny</button><button className="secondary-button" onClick={() => respond(false, "deny")}>Always deny</button>{!perCommandApproval && <button className="secondary-button" onClick={() => respond(true, "allow")}>Always allow</button>}<button className="primary-button" onClick={() => respond(true)}>Allow once</button></div>
    <div className="permission-footnote">{perCommandApproval ? "Terminal commands always require approval one at a time." : "Saved rules apply to every future task using this exact tool."}</div>
  </section></div>;
}

function formatPermissionInput(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "desktop_terminal_run") return JSON.stringify({ command: input.command }, null, 2);
  const sensitive = /password|secret|token|api.?key|authorization/i;
  const fillLooksSensitive = toolName === "browser_fill" && /password|secret|token|api.?key/i.test(String(input.selector ?? ""));
  const redact = (key: string, value: unknown): unknown => {
    if (sensitive.test(key) || (fillLooksSensitive && key === "value")) return "[redacted]";
    if (typeof value === "string" && key === "url") {
      try {
        const url = new URL(value);
        for (const name of url.searchParams.keys()) url.searchParams.set(name, "[redacted]");
        return url.toString();
      } catch { return value.slice(0, 500); }
    }
    if (Array.isArray(value)) return value.map(item => redact("", item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [childKey, redact(childKey, childValue)]));
    if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}…` : value;
    return value;
  };
  return (JSON.stringify(redact("", input), null, 2) ?? "{}").slice(0, 3000);
}
