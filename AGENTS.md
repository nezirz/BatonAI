# Project verification

- `npm test` builds the backend and runs Node regression tests in `scripts/*.test.mjs`.
- `npm run typecheck` checks backend TypeScript; `npm run ui:build` checks frontend TypeScript and builds the UI.
- Regression tests mock desktop execution and microphone input. On macOS they also compile the desktop AppleScript without executing it. Passing tests do not establish real Accessibility, Screen Recording, microphone permissions, or click accuracy on a live desktop.
- Desktop tool preparation, approval, and execution share mutable app/window state and must remain serialized. Queued actions must still be cancellable before approval completes.
- Coordinate screenshots and clicks use the same selected-window bounds, including the title bar. Preserve the same-target and unchanged-bounds checks.
- Voice capture keeps bounded pre-speech audio, trims trailing silence, and limits recordings to the local ASR model's 60-second input limit.
- Voice controls and app-generated text must use simple English only. The voice control vocabulary is `yes`, `no`, `continue`, `cancel`, and `repeat`; do not add translated aliases. Preserve dictated names, song titles, paths, URLs, and shell commands verbatim.
- Voice transcripts and model-suggested corrections require explicit confirmation; never restore timer-based auto-submit. Transcript confirmation does not replace individual tool approval.
- `scripts/voice-ui.test.mjs` exercises React voice review with mocked audio/RPC in an isolated headless browser. It uses `BATONAI_CHROMIUM_EXECUTABLE` or the installed macOS Brave executable and skips when neither exists. It does not interact with the user's browser profile or run real desktop actions.
- Chat with this user in Bosnian; keep application text and voice control words in English.
- `scripts/desktop-controls.test.mjs` runs the production AppleScript window-selection and label helpers against synthetic records and compiles the browser script without live actions. `scripts/browser-controls.test.mjs` exercises the production DOM adapter through mocked Apple Events against real isolated HTML: placeholder-only fields, verified fill, submission, stale references, permission denial, and text-injection safety. It does not establish that the user's browser permits Apple Events JavaScript.
- Visible-browser automation must never enable JavaScript-from-Apple-Events or OS permissions automatically. Keep fixed DOM operations, reference/window/tab/URL checks, and observed control metadata in approval prompts.
- Keep only the latest automatic `desktop_screenshot` in model inputs by default; preserve ordinary user attachments under their existing image budget and original screenshots in history. Simple song/video/track click screenshot verification has a short, tool-free completion path; general actions and compound requests must retain their action loop.
- UI task/history refresh must not block returning to voice capture after the backend finishes. The React voice test holds both the agent response and history refresh to verify that Working stays while the backend is active, but listening resumes without waiting for history.
- Native coordinate clicks use guarded CoreGraphics down/up events, not System Events AX coordinate clicks. Pointer tests mock event posting; the macOS event-factory test creates events without posting live input. Safari page automation uses current-tab index plus document time origin, not nonexistent Safari tab IDs.
- `PROJECT_CONTEXT.md` describes architecture and routing/privacy invariants.
