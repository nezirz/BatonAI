# BatonAI

Local-first, model-agnostic AI agent desktop app for macOS. BatonAI chats, runs tools on your Mac (browser, desktop apps, Terminal), and supports hands-free voice control — all through local models by default, with optional per-task cloud opt-in.

For architecture and development internals, see [PROJECT_CONTEXT.md](./PROJECT_CONTEXT.md).

## Quick start

```sh
npm install
ollama run inkling-2-mini:latest   # start the local model (leave running or use ollama serve)
npm run tauri dev
```

Then in the app:

1. In the **AI Models** window click **Connect** — BatonAI saves `http://127.0.0.1:11434` and discovers your installed Ollama models.
2. Pick a model (e.g. `inkling-2-mini:latest`) and click **Add model**.
3. Click **Use BatonAI** to switch to the compact, always-on-top command window. Drag the blue logo to move it. Type a task and press Enter — approve each tool action in the prompt that appears.

## Requirements

| Requirement | Why |
|---|---|
| macOS 13+ (Apple Silicon or Intel) | Desktop app and automation |
| Node.js 22.12+ and npm | Sidecar backend |
| Rust + Cargo + Xcode Command Line Tools | Tauri desktop build |
| [Ollama](https://ollama.com) | Local chat and voice transcription models |
| Google Chrome (optional) | Isolated browser tools |
| `frozenlab/qwen3-asr:0.6b` via `ollama pull` (optional) | Voice control |

## Everyday use

### Text commands

Type into the compact Agent window and press Enter or the arrow button. Examples:

- `Open Brave and search for jazz piano`
- `Open Terminal and run pwd`
- `In Brave, fill the Search field with jazz piano`, then `Click the Search button`

Every tool action pauses for permission. Choose **Allow once**, or save an allow/deny rule for that exact tool. **Stop task** cancels a running task.

### Voice control

1. One-time setup: `ollama pull frozenlab/qwen3-asr:0.6b` and keep Ollama running.
2. Click the microphone icon in the Agent window once (allow mic access). The voice session stays on until you click it again.
3. Speak a command in English. After ~0.8 s of silence, BatonAI transcribes locally and shows the text for review — **nothing runs automatically**.
4. Control the review with your voice or buttons:

| Say | Action |
|---|---|
| `yes` / `continue` | Run the displayed command |
| `no` | Request a correction |
| `repeat` | Discard and record again |
| `cancel` | Discard the draft |

You can also use **Edit text** or **Suggest correction locally** (a tool-free local model suggestion — still needs your confirmation). Tool actions still get their own permission prompts; confirming a transcript never grants tool permission.

Transcription is fully local (Ollama on `127.0.0.1:11434`, max 60 s per recording). It does not use Siri, Dictation, or Apple Speech Recognition — macOS asks for mic access only because the app records audio.

### Local vs cloud routing

- **Default: local only.** Requests go to your configured loopback model.
- **Cloud off** toggle in the compact window permits cloud routing for that one task, then resets.
- **Private** task mode / **Keep this task local** pins the run to a local model.
- BatonAI never falls back from a failed local request to a cloud provider.
- **Run check** in model settings sends only synthetic sample prompts (chat/tool/image) to the selected model — never your history or files.

### Images

Attach PNG, JPEG, or WebP (up to 4 MiB per message) in the Agent composer. Requires a vision-capable model.

### Terminal commands

Ask BatonAI to run something in Terminal — it shows the exact command for approval, then runs it in the visible macOS Terminal app.

## Tool overview

| Tools | What they do |
|---|---|
| Isolated browser | Playwright session (needs Chrome), no personal cookies; for pages BatonAI opens itself |
| Visible browser | `desktop_browser_read/fill/click` drive the real Safari/Brave/Chrome/Edge page via Apple Events |
| Desktop | Launch apps, inspect windows/controls, fill fields, type, press keys, take screenshots, coordinate clicks |
| Terminal | Run approved commands in the visible Terminal app |

**macOS permissions you may need to grant** (System Settings → Privacy & Security):

- **Accessibility** — inspect/click app controls
- **Automation** — control Safari/Chrome/etc.; the browser's *Allow JavaScript from Apple Events* setting must be enabled by you — BatonAI never enables it
- **Screen Recording** — window screenshots
- **Microphone** — voice control

If a browser blocks JavaScript-from-Apple-Events, BatonAI falls back to Accessibility/screenshot tools where possible.

## Optional: cloud and other providers

In **AI Models**:

- **Anthropic / OpenAI** — enter base URL + API key (stored in macOS Keychain), **Save settings**, **Test connection**, then add a model.
- **OpenAI compatible** — for LM Studio, vLLM, OpenRouter, etc. Use the server's `/v1` endpoint. Mark it *local* only for trusted loopback endpoints; anything else is treated as cloud.

Using a cloud model in Agent requires enabling cloud for that run.

## Build a release app

```sh
npm run tauri build   # produces app/DMG for the current Mac architecture
```

## Development commands

```sh
npm run tauri dev     # run the desktop app in dev mode
npm run build         # compile TypeScript backend
npm run ui:build      # typecheck + build React frontend
npm run typecheck     # backend typecheck
npm test              # build + run regression tests in scripts/*.test.mjs
```

## Troubleshooting

| Problem | Fix |
|---|---|
| **Connect Ollama** finds no models | Check Ollama is running; open `http://127.0.0.1:11434/api/tags` in a browser — it should list installed models |
| Browser automation won't start | Install Chrome, or set `BATONAI_CHROMIUM_EXECUTABLE` to the Chrome executable before launching |
| Desktop automation fails | Grant Accessibility, Automation, and Screen Recording permissions in System Settings |
| Browser page tools blocked | Enable *Allow JavaScript from Apple Events* in the browser's Develop settings |
| Model capability looks wrong | Review Vision / Tool calling / Streaming flags in the model form |
| Stop the dev app | Close the window or press `Ctrl+C` in the terminal running `npm run tauri dev` |
