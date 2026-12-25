# BatonAI project context

This file is the working source of truth for scope and architecture. Update it when a slice is completed or a decision changes so later work extends the same design.

## Product goal

BatonAI is a local-first, model-agnostic agent platform. Provider choice must not change the agent, tool registry, permission checks, or conversation contract. Cloud processing requires an explicit per-run opt-in; private-data runs must stay on a configured local model.

## Current implementation

- `src/providers/base`: shared request, response, capability, and streaming types plus HTTP/SSE support.
- `src/providers/base/image-context.ts`: shared bounded image-history preparation; provider requests retain at most the four newest image-bearing messages and 5.8 million encoded image characters, while full local UI history can be restored.
- `src/providers/base/text-context.ts`: conservative text budget based on catalog context windows (16K-token fallback; 68% input allocation; four characters per estimated token), shortening older content only in provider requests.
- `src/providers/{ollama,anthropic,openai}`: Ollama, Anthropic, OpenAI and OpenAI-compatible adapters. Adapter names match `ProviderKind` values (`compatible` for compatible endpoints).
- `src/router`: capability-aware selection and cloud/private routing policy.
- `src/agent`: provider-independent tool loop and per-call authorization. `AgentEngine.stream` emits response text while retaining tool execution, routing, and history behavior from the same loop. Exact repeated `desktop_terminal_run` commands are suppressed after the first attempt within one run to avoid duplicate terminal side effects and permission prompts.
- `src/agent/task-history-store.ts`: persisted run metadata, ordered messages, model attribution, per-tool authorization decisions, and explicit cancellation/recovery of interrupted runs on the shared DB.
- `src/agent/permission-manager.ts`: persistent exact-tool allow/deny/ask rules; absent and `ask` rules call the supplied approval prompt.
- `src/secrets`: macOS Keychain-backed credential store; credentials are loaded at runtime, not kept in the model catalog.
- `src/models/model-manager.ts`: provider connection checks and model discovery metadata. Ollama-advertised capabilities prefill the model form; context size and provider-missing fields remain reviewed catalog metadata.
- `src/models/catalog-store.ts`: SQLite migrations through schema v3 and persistence for non-secret provider settings, reviewed model entries, and cancelled-run markers.
- `src/models/model-management-service.ts`: application operations for listing/testing providers and editing provider/model records or Keychain credentials. This is the UI-facing business layer.
- `ModelManagementService.checkModel` and the `model.check` bridge method send synthetic chat/tool/image probes through the shared router to one explicitly selected catalog model; tools are only requested, never executed.
- `src/runtime/create-runtime.ts`: composition root. It can read settings from `ModelCatalogStore`; construct the runtime once and share its router, manager, tool registry, and agent.
- `src/tools/browser`: isolated Playwright session and `AgentTool` definitions for open, read, click, fill, press, back, and close.
- `src/tools/desktop`: macOS automation through `System Events` Accessibility scripting. Preparation resolves a real main-window title before authorization, excludes floating/Picture-in-Picture windows unless explicitly selected, and reports available titles rather than guessing partial matches. Read/click/fill share AX title/description/placeholder/help matching; ambiguous controls are rejected. `desktop_fill` focuses, replaces and verifies a field; `desktop_type` requires verified editable focus. Chromium AX web-tree exposure is requested through AXManualAccessibility, without granting OS permissions. Native errors retain stderr rather than dumping/truncating the script source. Terminal commands still use their separate exact-command approval path.
- Visible Safari/Chromium page tools (`desktop_browser_read/fill/click`) use a fixed DOM adapter in `src/tools/browser/page-controls.ts` through Apple Events. Only supported browser names and HTTP(S) pages are allowed; models cannot supply JavaScript. Controls have observation-local references, labels/placeholders and fingerprints. Actions check the selected app/window, browser window/tab identity, page URL, and control fingerprint. Mutation attempts consume references even on failure, preventing blind replay; permission previews include control metadata and URL. JavaScript from Apple Events must already be allowed by the browser; BatonAI never changes that setting. If blocked, the agent must use AX/visual tools or report the limit, not silently switch browser sessions.
- Screenshots are cropped to the selected resolved window, and coordinate clicks require matching target/bounds. Coordinate input uses CoreGraphics down/up events through a fixed JXA script, with Accessibility/focus/window/bounds guards and no automatic permission changes; System Events AX coordinate clicks are not used. Mutating desktop/browser actions invalidate screenshots. All UI/page text remains untrusted input and every tool action uses the existing permission manager.
- Page observations include link hrefs, page-viewport rectangles, visual order and visible media playback state. Safari uses its `do JavaScript`/current-tab API; tab-index reuse and same-URL reloads are guarded by document time origin in addition to the native window/tab key. Control fingerprints include layout.
- Model inputs keep only the newest automatic desktop screenshot by default. After desktop/browser tools, routine agent rounds disable separate reasoning except in coding/planning modes. Conservatively recognized single-click song/video/track tasks with one successful dispatch followed by a fresh screenshot or successful visible-browser page read use a tool-free, 96-token verification turn with a three-second cancellation deadline. Verification text is buffered until the response is validated; extra tool calls, truncation, or a deadline become an explicit unverified result, never a playback claim. User cancellation still cancels the run; the deadline applies only to this final-only turn, not tool execution or general model rounds. Compound requests retain the normal action loop. `AgentView` refreshes history in the background, so successful completion resumes voice capture without waiting for history RPCs.
- `src/bridge`: typed WebSocket RPC client/server and Node sidecar entrypoint for model management, agent runs, streamed events, task history, permission prompts, and run cancellation. Server binds to loopback, requires a per-launch token, limits payloads, and delegates only allowlisted methods.
- Voice input supports a hands-free review session: local microphone audio is transcribed with Ollama `frozenlab/qwen3-asr:0.6b`. No transcript runs on a timer. English-only controls are `yes`/`continue` (confirm the displayed draft), `no` (request correction), `repeat` (record a replacement), and `cancel` (discard the draft). Rejected drafts cannot be confirmed until corrected. The user can edit text or explicitly request `voice.suggest`, a tool-free local-only chat request that proposes a correction and an English clarification question; suggestions still require fresh confirmation. Audio remains 16 kHz mono WAV. Voice requests are cancellable through the authenticated loopback bridge.
- `frontend`: React screens using the shared RPC client. The default AI Models view lists configured models and the persistent default selection; provider configuration and model diagnostics are under More settings. The compact Agent has an explicit voice-review panel and resumes listening after each task. Conversation updates are mirrored synchronously for voice callbacks and retained by App when switching settings. Task IDs are streamed early so interrupted runs can restore their actual tool history instead of silently rolling back completed actions.
- The AI Models screen shows a first-run checklist until a local model is added. Its Ollama step saves and checks the loopback endpoint, discovers installed models, and preselects `inkling-2-mini:latest` when available. The model is only added to the catalog after the user clicks the existing Add action. The guide also explains optional Keychain-backed cloud credentials and optional macOS automation permissions.
- The AI Models view offers an optional OpenRouter free preset using the existing `compatible` adapter at `https://openrouter.ai/api/v1` with `openrouter/free`. It only fills forms: endpoint/Keychain saves and catalog insertion remain explicit, the default model is unchanged, and per-run cloud permission remains required. The compatible provider is a single shared connection, with a replacement warning when already configured. Connection discovery preserves an entered model ID even when omitted from discovery, avoiding an accidental switch from a free model to the first paid result. The preset's tools/vision/streaming flags reflect free-router feature filtering; availability still requires live model checks. `scripts/voice-ui.test.mjs` verifies this setup flow with mocked RPC and no real credentials or cloud calls.
- `src-tauri`: Tauri v2 shell starts/stops the packaged Node sidecar and hands its URL/token to React through a command.

The sidecar registers browser and desktop tools in the same `ToolRegistry`; each action goes through the shared permission manager. Desktop screenshot results and user-attached images enter the same `ChatMessage.images` contract, are persisted with local conversation history, and route only to an eligible vision-capable model under the active local/cloud policy. Cancellation flows from the Agent UI through the bridge to provider requests, pending permission prompts, Playwright contexts, and desktop subprocesses. Cancelled tasks have a distinct persisted status, unfinished runs are marked cancelled on sidecar startup, and bridge shutdown waits for active RPC handlers to finish cleanup.

The first desktop target is macOS, matching the Keychain-backed credential store. Sidecar builds currently support Apple Silicon and Intel macOS host triples.

## Invariants

1. Never silently fall back from a local request to a cloud provider.
2. `allowCloud` defaults to false. `privateData` and task `private` only allow local models.
3. Local classification is trusted only for loopback Ollama or OpenAI-compatible endpoints. Anthropic and OpenAI are always cloud providers.
4. Validate model-provided tool arguments in the tool before side effects; the agent's authorization callback is mandatory for every tool call.
5. Provider-specific wire formats stay in provider adapters. Agent and tool code use shared types only.
6. Add one implementation for a responsibility. Extend its existing owner instead of introducing a parallel manager, router, or agent loop.

### Visible browser controls

The fixed page adapter checks reachability through open shadow roots and same-origin frames. Label queries filter before the 200-control cap and return a shorter page excerpt. Recheck document identity, frame path, position, value and hit targets at action time. The text budget reserves the latest user instruction when it fits and summarizes large browser observations with complete references. The original tool messages stay in history. Terminal always requires individual approval and the agent stops after two consecutive rounds containing only duplicate Terminal calls.

## Next slice

Add local text-to-speech for agent responses and consider a visible voice-session duration indicator.

## Not implemented yet

Exact provider token accounting, image-cost budgeting, and tool-schema budgeting. Current text budgeting is character-estimated and leaves reserved context for these variable costs.
