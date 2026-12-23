# Project verification

- `npm test` builds the backend and runs Node regression tests in `scripts/*.test.mjs`.
- `npm run typecheck` checks backend TypeScript; `npm run ui:build` checks frontend TypeScript and builds the UI.
- Regression tests mock desktop execution and microphone input. On macOS they also compile the desktop AppleScript without executing it. Passing tests do not establish real Accessibility, Screen Recording, microphone permissions, or click accuracy on a live desktop.
- Desktop tool preparation, approval, and execution share mutable app/window state and must remain serialized. Queued actions must still be cancellable before approval completes.
- Coordinate screenshots and clicks use the same selected-window bounds, including the title bar. Preserve the same-target and unchanged-bounds checks.
- Voice capture keeps bounded pre-speech audio, trims trailing silence, and limits recordings to the local ASR model's 60-second input limit.
- `PROJECT_CONTEXT.md` describes architecture and routing/privacy invariants.
