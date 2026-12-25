# BatonAI

Local-first, model-agnostic AI agent desktop app. The agent loop uses a shared provider contract; provider-specific request and response formats stay inside adapters.

See [PROJECT_CONTEXT.md](./PROJECT_CONTEXT.md) for current architecture ownership, invariants, and the next implementation slice.

## Run BatonAI on macOS

### Requirements

- macOS 13 or newer on Apple Silicon or Intel. The sidecar build targets the current host architecture.
- Node.js 22.12 or newer and npm.
- Rust with Cargo, plus Xcode Command Line Tools for the Tauri desktop build.
- Ollama for local models. Google Chrome is optional and is used by the isolated browser tools.

Install the project dependencies and start the desktop app from the project directory:

```sh
npm install
npm run tauri dev
```

The Tauri development command builds the Node sidecar and starts the React UI. Make sure the Ollama service is running while using a local model. If the model is not already available, start it from Terminal with:

```sh
ollama run inkling-2-mini:latest
```

If you use another model, replace that name with its installed Ollama model ID.
If you already started the model, skip this command and continue in BatonAI.

### Connect Ollama and add your first model

1. Open the basic **AI Models** window and click **Connect**. BatonAI saves the default local endpoint `http://127.0.0.1:11434` and discovers installed models.
2. BatonAI preselects `inkling-2-mini:latest` when available. Choose an installed model and click **Add model**.
3. Optional: open **More settings** and run a model check. It sends synthetic chat, tool-call, and image prompts for enabled capabilities. The tool call is inspected and never executed.
5. The basic AI Models window lists configured models and lets you choose the default. Open **More settings** for provider setup, capability checks, and diagnostics. Click **Use BatonAI** to switch to the compact, always-on-top command window. Drag the blue logo to move it out of the way. Type a task and press the arrow button or Enter.

Tool actions pause for permission by default. Review each request and choose **Allow once** or save an exact-tool allow/deny rule. Use **Stop task** to cancel an active run.

### Use voice control

1. Keep Ollama running and install the local transcription model once: `ollama pull frozenlab/qwen3-asr:0.6b`.
2. In the compact Agent window, click the microphone icon once and allow microphone access. The voice conversation stays active until you click the icon again.
3. Speak a command in English. After about 0.8 seconds of silence, BatonAI transcribes locally and asks you to review it. Nothing runs automatically. Say **yes** or **continue** to run the displayed command, **no** to correct it, **repeat** to discard it and record again, or **cancel** to discard it. Only these English control words are recognized, apart from case and trailing punctuation.
4. You can also use the review buttons, **Edit text**, or **Suggest correction locally**. A suggestion uses a configured local chat model without tools or cloud fallback and still needs confirmation. Names, song titles, URLs, paths, and shell commands must not be silently changed. Review suggestions carefully.
5. Approve or deny each tool action separately in the permission dialog. Transcript confirmation does not grant tool permission. Use the microphone button to stop the voice conversation and the × icon to interrupt the current agent run. After a task finishes, listening resumes.

Follow-up commands retain the current conversation and recent successful app/page context, including when returning from model settings during the same app session. For a named browser such as Brave, the agent uses desktop tools rather than switching to BatonAI's separate isolated browser. For example, say “Open Brave and search for Odlučila tetka”, confirm with “yes”, then give your next instruction about that page. “Open Terminal and run pwd” uses the approved Terminal command tool once in a new Terminal session.

Voice transcription uses the Qwen3-ASR 0.6B model through local Ollama; recordings up to 60 seconds are accepted. Audio is sent only to `127.0.0.1:11434` on this Mac. This does not use Apple Speech Recognition, Siri, or Dictation. macOS still asks for microphone access because the app needs to record audio.

### Data routing

Cloud use is off by default in Agent. Turn on **Cloud off** in the compact window for one task to permit routing to a configured cloud provider; the permission resets after that task. **Keep this task local** and the **Private** task mode in the full settings view pin the run to a configured loopback model. BatonAI does not fall back from a local request to cloud after an error.

The **Run check** button is a separate, explicit action: it sends only synthetic sample prompts to the selected model, including a cloud model if that is the selected entry. It does not send task history or attached files.

### Optional cloud providers

In **AI Models**, select Anthropic or OpenAI, enter its base URL and API key, then click **Save settings** and **Test connection**. Keys are stored in macOS Keychain. Select a discovered model or enter its model ID, review capability metadata, and add it to the catalog. To use it in Agent, enable **Allow cloud models** for that run.

For LM Studio, vLLM, or another OpenAI-compatible server, select **OpenAI compatible** and use that server's OpenAI-style `/v1` endpoint. Mark it local only when it is a trusted loopback endpoint; otherwise BatonAI treats it as cloud.

### Controlling the visible browser by voice

1. Say “In Brave, fill the Search field with jazz piano.” Confirm the transcript with **yes**. Check the field and page in the tool prompt.
2. Say “Click the Search button.” Confirm again. BatonAI can read the updated controls before the click. The agent reply appears briefly under the command bar.
3. If several controls have the same name, include a location or label. Scroll the control into view if needed.

BatonAI can look inside open shadow roots and same-origin frames. Other sites embedded in a page, closed shadow roots and custom canvas controls may require Accessibility or a screenshot. A click alone does not confirm that the site accepted an action.

### Images, browser, and desktop tools

- Attach PNG, JPEG, or WebP images in Agent. Each message accepts up to 4 MiB total and needs an eligible vision model.
- Browser tools use an isolated Playwright browser context and require Google Chrome at its standard macOS app path. They do not use your personal browser cookies.
- Desktop tools can launch a named app and open an HTTP(S) URL after approval. They resolve the actual main window instead of defaulting to Picture-in-Picture, expose Accessibility titles/descriptions/placeholders, and reject ambiguous matches. `desktop_fill` focuses a uniquely labelled field, replaces its contents, and verifies its value; `desktop_type` refuses an unknown or secure focus. Screenshots and coordinate clicks remain tied to the same selected window and bounds.
- `desktop_browser_read`, `desktop_browser_fill`, and `desktop_browser_click` operate on the actual visible Safari/Brave/Chrome/Edge page through Apple Events, not the isolated Playwright session. The read returns visible controls with labels, placeholders, and short-lived references. Fill checks the observed URL/window/tab/control, emits input/change events, and verifies the value. Read again after filling to get a fresh Search-button reference, click once, then inspect results. Every action still goes through tool authorization; the permission prompt includes the observed control and page URL.
- Visible-browser DOM access requires macOS Automation permission and the browser's **Allow JavaScript from Apple Events** setting. BatonAI never enables that setting automatically. If the browser blocks it, use Accessibility inspection/fill or screenshot-guided actions; those paths can still be limited by what the app exposes. Accessibility, Automation, and Screen Recording permissions may be needed for native tools. Text-only chat and the isolated browser do not need desktop permissions.
- Coordinate fallback sends one guarded native CoreGraphics mouse down/up pair after checking Accessibility permission, the frontmost app, selected window and unchanged screenshot bounds. Dispatch is not proof of navigation or playback; a fresh observation must verify it.
- Model requests retain only the newest automatic desktop screenshot by default, rather than repeatedly interpreting up to four old screens. A simple single-click song/video/track request followed by a fresh screenshot uses a short verification-only response (96-token cap, no further tools); compound tasks retain the normal action loop. Voice listening resumes when the backend finishes, without waiting for the history list to refresh.
- To run a shell command, ask BatonAI to run it in Terminal. BatonAI shows the exact command for approval each time, then runs it in the visible macOS Terminal app. It can inspect open app windows and click controls by their accessible labels; name the app and window when several are open.

### Troubleshooting

- If **Connect Ollama** finds no models, confirm Ollama is running and check `http://127.0.0.1:11434/api/tags` in a browser. The endpoint should return an installed model list.
- If a model is listed but a capability is wrong, review its Vision, Tool calling, and Streaming settings in the model form before adding it.
- If browser automation cannot start, install Google Chrome or set `BATONAI_CHROMIUM_EXECUTABLE` to the Chrome executable path before launching BatonAI.
- If desktop automation fails, check the Accessibility, Automation, and Screen Recording permissions in macOS System Settings.
- To stop the development app, close its window or press `Ctrl+C` in the terminal where `npm run tauri dev` is running.

## Build the macOS app

To create a release app or DMG for the current Mac architecture:

```sh
npm run tauri build
```

The build hooks compile the TypeScript sidecar and React UI before packaging. Cross-architecture sidecar builds are not configured.

## Included now

- Shared chat, tool, image, response, and streaming types.
- Ollama, Anthropic, OpenAI, and OpenAI-compatible HTTP adapters.
- Model router with task matching, capability checks, private-data pinning, and an explicit cloud permission flag.
- Model manager service for provider health and model discovery, with capability metadata kept in an explicit catalog.
- SQLite catalog persistence with versioned migration for provider settings and model metadata.
- Model management service for settings, credentials, model catalog updates, provider checks, and synthetic model checks.
- Authenticated loopback WebSocket RPC bridge between the management service and a UI client.
- Tauri v2 sidecar lifecycle and React AI Models/Agent screens over the shared bridge client.
- Agent tool registry and execution loop with per-call authorization.
- Agent streaming through provider adapters, bridge events, and incremental chat rendering.
- SQLite-backed agent run history and exact-tool permission rules.
- Isolated Playwright browser session and permission-gated browser tools.
- macOS frontmost-app automation through Accessibility scripting and permission-gated desktop tools.
- macOS Keychain secret-store adapter.
- First-run AI Models guide that saves and checks the local Ollama endpoint, discovers models, prefills advertised capabilities, and points to adding the first model.
- Provider-independent catalog model checks for basic chat and each configured tool/vision capability.

## Provider setup

Construct each provider with runtime configuration. Do not put API keys in model descriptors or checked-in configuration:

```ts
import { AnthropicProvider, OllamaProvider, OpenAIProvider, OpenAICompatibleProvider } from "./src/index.js";

const providers = [
  new OllamaProvider(),
  new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY }),
  new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY }),
  new OpenAICompatibleProvider({ baseUrl: "http://127.0.0.1:1234/v1" })
];
```

Use `MacOSKeychainSecretStore` to load and save provider credentials in Keychain, then pass the retrieved value to the adapter at startup. The default Keychain service is `BatonAI`. The store throws on non-macOS platforms.

`createManagedProviders` reads cloud credentials using Keychain account names such as `anthropic:api-key` and `openai:api-key`. `ModelManager.refresh()` checks provider connectivity and discovers model IDs. Ollama's advertised vision, tool, and streaming capabilities are prefills in the model form; context windows and any fields a provider does not report stay explicit catalog data.

Persist non-secret settings with `ModelCatalogStore`; pass the store to `createBatonRuntime` to wire persisted provider/model settings into the existing router and manager:

```ts
const catalog = new ModelCatalogStore("/path/to/batonai.sqlite");
const runtime = await createBatonRuntime({ catalog, secrets: new MacOSKeychainSecretStore() });
const modelScreenData = await runtime.models.refresh();
const managementSnapshot = await runtime.modelManagement?.getSnapshot();
```

Use the returned `modelManagement` service for UI actions such as `saveProvider`, `saveModel`, `saveCredential`, `removeCredential`, and `checkProvider`. The Tauri shell only manages the sidecar lifecycle; the service owns provider and catalog behavior.

`ModelManagementBridgeServer` exposes only the typed management RPC methods on `127.0.0.1` and requires a fresh token for each app launch. The Tauri `start_management_bridge` command starts the sidecar, reads its ready line, and hands the URL and token to React. The UI uses `ModelManagementBridgeClient` after that handoff.

The sidecar entrypoint is `dist/bridge/sidecar.js` (`npm run build`, then `npm run start:sidecar`). Set `BATONAI_DATABASE_PATH` and `BATONAI_BRIDGE_TOKEN` in its process environment. It prints one JSON `ready` line containing the loopback URL to stdout; the token is never printed.

## Routing and data policy

Register models with truthful per-model capabilities and a local/cloud classification. Set `allowCloud: true` only when the current user action authorizes cloud processing. `privateData: true` and the `private` task can only select a local model. The router errors if no eligible model is registered; it never silently retries a failed local request against a cloud provider.

```ts
const { response } = await router.chat(
  { messages: [{ role: "user", content: "Summarize this" }] },
  { task: "general", allowCloud: false }
);
```

The adapters normalize provider tool calls into `ToolCall`. The agent remains responsible for permission checks and tool execution. Tool arguments from a model are untrusted input and should be validated by each tool before side effects.

## Browser tools

`BrowserSession` uses an isolated, headless Playwright context with no user cookies or downloads. It only navigates to HTTP/HTTPS pages and caps returned visible text. Each browser action still passes through the agent's `authorizeTool` callback when registered in `ToolRegistry`. Page text is marked as untrusted input.

`playwright-core` does not install a browser. On macOS the session looks for Google Chrome at its standard app path; pass `executablePath` to `BrowserSession` or set `BATONAI_CHROMIUM_EXECUTABLE` when Chrome is installed elsewhere. Register tools in the existing runtime with `tools: createBrowserTools(browserSession)`. The browser tool package does not create a second agent or permission layer.

## Desktop tools

`DesktopSession` uses macOS `System Events` Accessibility scripting and targets the app captured before approval or an explicitly named running app/window. Its tools launch named apps, run explicitly requested commands in the visible Terminal app, inspect app/window/control labels, bring an app forward for an optimized screenshot, click an exactly named accessible control, type into the focused control, and press a small allowlisted set of keys. Desktop actions use the shared per-call permission gate; Terminal commands always require one-call approval. macOS may require the BatonAI sidecar/app to be granted Accessibility, Automation, and Screen Recording permissions in System Settings. UI labels and screenshot content are treated as untrusted input.

The Agent composer accepts PNG, JPEG, and WebP images up to 4 MiB total per message. Image attachments and desktop screenshots use the existing `ChatMessage.images` provider contract. Each model request keeps at most the newest four image-bearing messages and caps encoded image data at 5.8 MB; older image bytes are omitted from provider context while the UI retains them locally. The router only selects a vision-capable model eligible under the current private/local and cloud-consent settings; it does not fall back to a cloud model.

The router also bounds text sent to each model using its catalog context window, reserving about 32% for output and provider/tool framing. If a model has no configured context size, it uses a conservative 16K-token estimate. The estimate uses four characters per token and shortens older message text first; the agent's local task history keeps the complete conversation. This is a safety budget, not exact provider token accounting, and image and tool-schema token use can still vary by model.

The model catalog's **Run check** action sends synthetic prompts to the selected model for a short chat response, a tool call when tool calling is enabled, and an image prompt when vision is enabled. It never executes the returned tool call or includes conversation history. Clicking the action explicitly sends those samples to that provider, including cloud providers.

The Agent screen's Stop task button cancels the active bridge run. Cancellation aborts provider requests, dismisses any waiting tool permission prompt, closes an active isolated browser context, and terminates active desktop scripting/capture subprocesses. Cancelled tasks have their own persisted status; on sidecar startup, any run left in `running` state is marked cancelled. Bridge shutdown waits for in-flight RPC cleanup.

When `createBatonRuntime` receives a `ModelCatalogStore`, it also wires a `TaskHistoryStore` into `AgentEngine`. Each run persists its request messages, assistant/tool messages, chosen model, cloud/private flags, and tool authorization decisions in the same local SQLite database. `PermissionManager` stores exact-name `allow`, `deny`, or `ask` rules; absent rules default to the supplied approval prompt. The permission audit table stores only tool names and decisions, not tool inputs. Image bytes are stored locally with the run that received them; later provider contexts may omit older image bytes under the image budget. Provider API keys remain in Keychain.

## Current boundary

The model-management and Agent screens use the existing service and bridge. Browser and desktop tools plus durable task/permission storage are registered in the sidecar runtime. Agent text output streams through the same provider-independent loop; providers without streaming capability return through the same event path after a normal chat request. Desktop screenshot and user image input flow through the existing vision route. Active runs can be cancelled through the bridge and UI. Image and text context are bounded before each provider call; provider token accounting and exact image cost remain approximate.
