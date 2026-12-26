import assert from "node:assert/strict";
import { test } from "node:test";
import { DesktopSession } from "../dist/tools/desktop/desktop-session.js";
import { ToolRegistry } from "../dist/agent/tool-registry.js";
import { OllamaProvider } from "../dist/providers/ollama/ollama-provider.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";

const allow = async () => true;

const ollamaStream = async text => {
  const provider = new OllamaProvider();
  provider.fetch = async () => new Response(text);
  return Array.fromAsync(provider.stream({ model: "test", messages: [] }));
};

test("OpenRouter free uses the compatible wire format and requires cloud permission", async () => {
  const { OpenAICompatibleProvider } = await import("../dist/providers/openai/openai-provider.js");
  const { ModelRouter } = await import("../dist/router/model-router.js");
  const provider = new OpenAICompatibleProvider({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "synthetic-test-key" });
  const calls = [];
  provider.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, options, body });
    if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: [DONE]\n\n');
    return Response.json({ model: "selected/free-model", choices: [{ message: { content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "sample", arguments: '{"value":"ok"}' } }] }, finish_reason: "tool_calls" }] });
  };
  const router = new ModelRouter([{ id: "openrouter/free", provider: "compatible", local: false, capabilities: { tools: true, vision: true, streaming: true } }]).register(provider);
  const request = { messages: [{ role: "user", content: "Describe this sample", images: [{ mediaType: "image/png", data: "c2FtcGxl" }] }], tools: [{ name: "sample", description: "Synthetic probe", inputSchema: { type: "object" } }], maxTokens: 64 };
  await assert.rejects(router.chat(request, { allowCloud: false }), /No eligible/);
  await assert.rejects(router.chat(request, { allowCloud: true, privateData: true }), /No eligible/);
  await assert.rejects(router.chat(request, { allowCloud: true, task: "private" }), /No eligible/);
  assert.equal(calls.length, 0);
  const result = await router.chat(request, { allowCloud: true });
  assert.deepEqual(result.response.toolCalls, [{ id: "call-1", name: "sample", arguments: { value: "ok" } }]);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].options.headers.authorization, "Bearer synthetic-test-key");
  assert.equal(calls[0].body.model, "openrouter/free");
  assert.equal(calls[0].body.messages[0].content[1].image_url.url, "data:image/png;base64,c2FtcGxl");
  assert.equal(calls[0].body.tools[0].function.name, "sample");
  assert.equal(calls[0].body.max_tokens, 64);
  const chunks = await Array.fromAsync(router.stream(request, { allowCloud: true }));
  assert.ok(chunks.some(({ chunk }) => chunk.type === "text" && chunk.text === "Hello"));
  assert.ok(chunks.some(({ chunk }) => chunk.type === "done"));
  assert.equal(calls[1].body.stream, true);
  const explicit = await router.chat(request, { allowCloud: false, preferredModelId: "openrouter/free" });
  assert.equal(explicit.selection.model.id, "openrouter/free");
  await assert.rejects(router.chat(request, { allowCloud: false, privateData: true, preferredModelId: "compatible:openrouter/free" }), /No eligible/);
});

test("Ollama calls in separate stream records have distinct indices", async () => {
  const chunks = await ollamaStream([
    { message: { tool_calls: [{ function: { name: "desktop_read", arguments: { application: "Safari" } } }] } },
    { message: { tool_calls: [{ function: { name: "desktop_click", arguments: { name: "Go" } } }] } },
    { done: true }
  ].map(JSON.stringify).join("\n"));
  assert.deepEqual(chunks.filter(chunk => chunk.type === "tool-call-delta").map(chunk => chunk.index), [0, 1]);
});

test("Ollama stream errors and incomplete responses are not treated as success", async () => {
  await assert.rejects(ollamaStream('{"error":"out of memory"}\n'), /out of memory/);
  await assert.rejects(ollamaStream('{"message":{"content":"partial"}}\n'), /ended|incomplete/i);
});

test("shared tool targets cannot change while an approval is pending", async () => {
  const registry = new ToolRegistry();
  let target;
  let approve;
  const pendingApproval = new Promise(resolve => { approve = resolve; });
  registry.register({
    name: "target", description: "", inputSchema: {},
    prepare: async input => { target = input.target; return {}; },
    execute: async () => target
  });
  const first = registry.execute("target", { target: "first" }, () => pendingApproval);
  await new Promise(resolve => setImmediate(resolve));
  const second = registry.execute("target", { target: "second" }, allow);
  await new Promise(resolve => setImmediate(resolve));
  approve(true);
  assert.equal(await first, "first");
  assert.equal(await second, "second");
});

test("a queued tool cancels without waiting for another task's approval", async () => {
  const registry = new ToolRegistry();
  let approve;
  const calls = [];
  registry.register({ name: "queued", description: "", inputSchema: {}, execute: async input => { calls.push(input.id); } });
  const approval = new Promise(resolve => { approve = resolve; });
  const first = registry.execute("queued", { id: 1 }, () => approval);
  await new Promise(resolve => setImmediate(resolve));
  const controller = new AbortController();
  const second = registry.execute("queued", { id: 2 }, allow, controller.signal);
  controller.abort(new Error("cancelled queued action"));
  await assert.rejects(second, /cancelled queued action/);
  approve(true);
  await first;
  await registry.execute("queued", { id: 3 }, allow);
  assert.deepEqual(calls, [1, 3]);
});

test("editable accessible controls can be focused before typing", async () => {
  const session = new DesktopSession();
  session.runTargetScript = async (_action, args) => args[0];
  for (const role of ["text field", "text area", "combo box"]) assert.equal(await session.click(role, "Search"), role);
});

test("desktop AppleScript compiles on macOS without executing actions", { skip: process.platform !== "darwin" }, async () => {
  const source = await readFile(new URL("../src/tools/desktop/desktop-session.ts", import.meta.url), "utf8");
  const scripts = [...source.matchAll(/(?:const APPLESCRIPT = |const script = )String.raw`([\s\S]*?)`;/g)].map(match => match[1]);
  assert.equal(scripts.length, 2);
  const directory = await mkdtemp(join(tmpdir(), "batonai-compile-test-"));
  try {
    for (const [index, script] of scripts.entries()) await promisify(execFile)("/usr/bin/osacompile", ["-o", join(directory, `desktop-${index}.scpt`), "-e", script]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("screenshots capture the window bounds used for normalized clicks", { skip: process.platform !== "darwin" }, async () => {
  const calls = [];
  const session = new DesktopSession(async (command, args) => {
    calls.push({ command, args });
    if (command.endsWith("sips")) await writeFile(args.at(-1), Buffer.from("test-image"));
    return { stdout: "", stderr: "" };
  });
  session.runScript = async args => args[0] === "exists" ? args[1] : args[0] === "window" ? "Safari main" : "-800,200,800,600";
  await session.prepare("Safari");
  const screenshot = await session.screenshot();
  assert.equal(screenshot.mediaType, "image/jpeg");
  const capture = calls.find(call => call.command.endsWith("screencapture"));
  assert.deepEqual(capture.args.slice(0, 3), ["-x", "-R", "-800,200,800,600"]);
  assert.deepEqual(session.lastScreenshot, { application: "Safari", window: "Safari main", bounds: "-800,200,800,600" });
});

test("coordinate clicks require a screenshot of the same target and unchanged bounds", async () => {
  const session = new DesktopSession();
  session.runScript = async args => args[0] === "exists" ? args[1] : args[0] === "window" ? `${args[1]} main` : "100,200,800,600";
  await session.prepare("Safari");
  await assert.rejects(session.clickAt(0.5, 0.5), /screenshot/i);
  session.lastScreenshot = { application: "Safari", window: "Safari main", bounds: "100,200,800,600" };
  session.runTargetScript = async action => action === "bounds" ? "101,200,800,600" : "clicked";
  await assert.rejects(session.clickAt(0.5, 0.5), /moved|resized/i);
  session.runTargetScript = async action => action === "bounds" ? "100,200,800,600" : "clicked";
  assert.equal(await session.clickAt(0.5, 0.5), "clicked");
  await session.prepare("Finder");
  await assert.rejects(session.clickAt(0.5, 0.5), /screenshot/i);
});

test("invalid coordinates never execute desktop actions", async () => {
  const session = new DesktopSession();
  for (const [x, y] of [[NaN, 0], [0, Infinity], [-0.1, 0], [0, 1.1]]) {
    assert.throws(() => session.clickAt(x, y), /fractions/);
  }
});

async function voiceFixture(t) {
  let processor;
  let now = 0;
  let stopped = false;
  const node = () => ({ connect() {}, disconnect() {} });
  class AudioContext {
    sampleRate = 16000;
    destination = {};
    createMediaStreamSource() { return node(); }
    createScriptProcessor() { processor = node(); return processor; }
    createGain() { return { ...node(), gain: { value: 0 } }; }
    async resume() {}
    async close() {}
  }
  for (const [key, value] of Object.entries({
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() { stopped = true; } }] }) } },
    AudioContext,
    window: { setTimeout: callback => { callback(); return 0; } }
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  t.mock.method(performance, "now", () => now);
  const source = await readFile(new URL("../frontend/src/voice/local-voice-recorder.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
  const { startLocalVoiceCapture } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  return {
    startLocalVoiceCapture,
    get stopped() { return stopped; },
    feed(amplitude, count) {
      for (let i = 0; i < count; i++) {
        now += 256;
        processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(amplitude) } });
      }
    }
  };
}

test("voice input discards long idle silence and trims the silence after speech", async t => {
  const fixture = await voiceFixture(t);
  let ended = 0;
  const capture = await fixture.startLocalVoiceCapture(() => ended++);
  fixture.feed(0, 300);
  fixture.feed(0.1, 2);
  fixture.feed(0, 5);
  assert.equal(ended, 1);
  const wav = Buffer.from(await capture.stop(), "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.ok(wav.readUInt32LE(40) / 32000 < 2);
  assert.equal(fixture.stopped, true);
});

test("voice recordings stop growing at the ASR duration limit", async t => {
  const fixture = await voiceFixture(t);
  let ended = 0;
  const capture = await fixture.startLocalVoiceCapture(() => ended++);
  fixture.feed(0.1, 300);
  assert.equal(ended, 1);
  const wav = Buffer.from(await capture.stop(), "base64");
  assert.ok(wav.readUInt32LE(40) <= 60 * 32000);
});

test("silent recordings are rejected and release the microphone", async t => {
  const fixture = await voiceFixture(t);
  const capture = await fixture.startLocalVoiceCapture();
  fixture.feed(0, 10);
  await assert.rejects(capture.stop(), /No speech/);
  assert.equal(fixture.stopped, true);
});
