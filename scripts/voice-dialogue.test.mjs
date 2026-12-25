import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { compactTextContext } from "../dist/providers/base/text-context.js";
import { compactImageContext } from "../dist/providers/base/image-context.js";
import { AgentApplicationService, recentAutomationContext } from "../dist/agent/agent-application-service.js";
import { ModelManagementService } from "../dist/models/model-management-service.js";
import { OllamaProvider } from "../dist/providers/ollama/ollama-provider.js";
import { DesktopSession } from "../dist/tools/desktop/desktop-session.js";
import { AgentEngine } from "../dist/agent/agent-engine.js";
import { ModelManagementBridgeServer, createManagementBridgeToken } from "../dist/bridge/management-bridge-server.js";
import { ModelManagementBridgeClient } from "../dist/bridge/management-bridge-client.js";

const source = await readFile(new URL("../frontend/src/voice/voice-dialogue.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
const { emptyVoiceDraft, receiveVoiceTranscript } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
const preview = text => receiveVoiceTranscript(emptyVoiceDraft(), text).draft;

for (const confirmation of ["yes", "Yes.", "YES!", "Yes,", "continue", "Continue."]) {
  test(`voice confirmation '${confirmation}' runs only the pending transcript`, () => {
    const draft = preview("Open Brave and search for Odlučila tetka");
    assert.equal(draft.phase, "confirm");
    const next = receiveVoiceTranscript(draft, confirmation);
    assert.equal(next.command, draft.text);
    assert.deepEqual(next.draft, emptyVoiceDraft());
    assert.equal(receiveVoiceTranscript(next.draft, confirmation).command, undefined);
  });
}

test("a command never executes just because it was transcribed", () => {
  const next = receiveVoiceTranscript(emptyVoiceDraft(), "run Terminal and run pwd");
  assert.equal(next.command, undefined);
  assert.equal(next.draft.text, "run Terminal and run pwd");
});

test("rejecting a transcript requires a correction and a fresh confirmation", () => {
  let next = receiveVoiceTranscript(preview("search the wrong song"), "No.");
  assert.equal(next.draft.phase, "revise");
  next = receiveVoiceTranscript(next.draft, "yes");
  assert.equal(next.command, undefined);
  next = receiveVoiceTranscript(next.draft, "I meant search for Odlučila tetka");
  assert.equal(next.command, undefined);
  assert.equal(next.draft.text, "search for Odlučila tetka");
  assert.equal(receiveVoiceTranscript(next.draft, "yes").command, "search for Odlučila tetka");
});

for (const phrase of ["repeat", "Repeat!", "cancel", "Cancel."]) {
  test(`'${phrase}' discards the old transcript`, () => {
    const next = receiveVoiceTranscript(preview("old command"), phrase);
    assert.equal(next.command, undefined);
    assert.deepEqual(next.draft, emptyVoiceDraft());
    assert.equal(receiveVoiceTranscript(next.draft, "continue").command, undefined);
    assert.equal(receiveVoiceTranscript(next.draft, "new command").draft.text, "new command");
  });
}

test("confirmation words inside a longer sentence cannot approve a command", () => {
  for (const text of ["yes but change the song", "okay no", "no, do something else", "please say yes"]) {
    const next = receiveVoiceTranscript(preview("old command"), text);
    assert.equal(next.command, undefined);
    assert.equal(next.draft.phase, "confirm");
  }
});

test("only simple English controls can confirm or reject a draft", () => {
  for (const text of ["da", "ne", "potvrdi", "u redu", "ponovi", "OK"]) {
    const next = receiveVoiceTranscript(preview("old command"), text);
    assert.equal(next.command, undefined);
    assert.equal(next.draft.phase, "confirm");
    assert.equal(next.draft.text, text);
  }
});

test("system instructions survive long conversation compaction", () => {
  const system = { role: "system", content: "Always preserve the target and never bypass approval." };
  const context = compactTextContext([system, { role: "user", content: "old ".repeat(5000) }, { role: "assistant", content: "tool result ".repeat(5000) }, { role: "user", content: "now fill that field" }], { contextWindow: 1024 });
  assert.equal(context.messages[0].content, system.content);
  assert.equal(context.messages.at(-1).content, "now fill that field");
});

const toolTurn = (name, args, result, id = "call-1") => [
  { role: "assistant", content: "", toolCalls: [{ id, name, arguments: args }] },
  { role: "tool", name, toolCallId: id, content: typeof result === "string" ? result : JSON.stringify(result) }
];

test("follow-up context uses successful app/page observations, not failed targets", () => {
  const messages = [
    ...toolTurn("desktop_open_application", { application: "Brave Browser" }, "Opened Brave Browser"),
    ...toolTurn("desktop_read", { application: "Brave Browser" }, { text: "Application: Brave Browser\nWindow: Search results" }),
    ...toolTurn("desktop_open_application", { application: "Safari" }, { error: "Permission denied" })
  ];
  const context = recentAutomationContext(messages);
  assert.match(context, /Brave Browser/);
  assert.match(context, /Search results/);
  assert.doesNotMatch(context, /Safari/);
  assert.match(recentAutomationContext([...messages, ...toolTurn("browser_open", { url: "https://example.com" }, { url: "https://example.com", title: "Example" })]), /isolated-browser/);
});

test("switching apps drops the previous app's URL from the active context", () => {
  const messages = [
    ...toolTurn("desktop_open_application", { application: "Brave Browser", url: "https://example.com" }, "Opened Brave Browser"),
    ...toolTurn("desktop_terminal_run", { command: "pwd" }, "Sent the command once")
  ];
  const context = recentAutomationContext(messages);
  assert.match(context, /Terminal/);
  assert.doesNotMatch(context, /example.com|Brave Browser/);
});

test("agent prompt keeps follow-ups in the named browser and preserves prior messages", async () => {
  let options;
  const service = new AgentApplicationService({ run: async value => { options = value; } }, {});
  const history = toolTurn("desktop_open_application", { application: "Brave Browser" }, "Opened Brave Browser");
  await service.run({ messages: [...history, { role: "user", content: "now search for the song" }] }, async () => ({ allowed: true }));
  assert.match(options.messages[0].content, /Complete every part/);
  assert.match(options.messages[0].content, /command\+l/);
  assert.match(options.messages[0].content, /NOT the user's visible/);
  assert.match(options.messages[0].content, /Brave Browser/);
  assert.deepEqual(options.messages.slice(1, -1), history);
});

test("desktop follow-ups reuse the last target even when the overlay has focus", async () => {
  const session = new DesktopSession();
  const calls = [];
  session.runScript = async args => { calls.push(args); return args[0] === "frontmost" ? "BatonAI" : args[0] === "window" ? "YouTube - Brave" : args[1]; };
  await session.prepare("Brave");
  const target = await session.prepare();
  assert.equal(target.targetApplication, "Brave Browser");
  assert.deepEqual(calls.at(-2), ["exists", "Brave Browser"]);
  assert.equal(target.targetWindow, "YouTube - Brave");
  session.runTargetScript = async (_action, args) => args[0];
  assert.equal(await session.press("command+l"), "command+l");
});

test("Terminal sends the exact command once into a fresh Terminal session", { skip: process.platform !== "darwin" }, async () => {
  const calls = [];
  const session = new DesktopSession(async (_command, args) => { calls.push(args); return { stdout: "Sent once", stderr: "" }; });
  assert.equal(await session.runTerminalCommand("pwd"), "Sent once");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].at(-1), "pwd");
  assert.match(calls[0][1], /do script \(item 1 of argv\)/);
  assert.doesNotMatch(calls[0][1], /keystroke/);
  assert.equal(session.targetApplication, "Terminal");
});

test("interrupted tasks retain completed results and close unexecuted tool calls", async () => {
  const controller = new AbortController();
  const stored = [];
  const events = [];
  const history = { start: () => "interrupted-task", appendMessage: (_id, message) => stored.push(message), recordModel() {}, cancel() {} };
  const selection = { model: { id: "test", provider: "ollama" } };
  const router = { async *stream() {
    yield { selection, chunk: { type: "tool-call-delta", index: 0, id: "first", name: "first_action", argumentsDelta: "{}" } };
    yield { selection, chunk: { type: "tool-call-delta", index: 1, id: "second", name: "second_action", argumentsDelta: "{}" } };
    yield { selection, chunk: { type: "done" } };
  } };
  const tools = { definitions: () => [], execute: async () => { controller.abort(new Error("interrupted")); return "completed first action"; } };
  await assert.rejects(new AgentEngine(router, tools, history).stream({ messages: [{ role: "user", content: "perform two actions" }], authorizeTool: async () => true, signal: controller.signal }, event => events.push(event)), /interrupted/);
  assert.deepEqual(events[0], { type: "task", taskId: "interrupted-task" });
  assert.equal(stored.find(message => message.toolCallId === "first").content, "completed first action");
  assert.match(stored.find(message => message.toolCallId === "second")?.content ?? "", /not executed|interrupted/i);
});

test("live automation sends only the newest desktop screenshot while preserving user attachments and local history", () => {
  const image = data => ({ mediaType: "image/jpeg", data });
  const messages = [
    { role: "user", content: "reference image", images: [image("uploaded")] },
    { role: "user", name: "desktop_screenshot", content: "before click", images: [image("old-screen")] },
    { role: "user", name: "desktop_screenshot", content: "after click", images: [image("new-screen")] }
  ];
  const result = compactImageContext(messages);
  assert.deepEqual(result.messages.flatMap(message => message.images?.map(item => item.data) ?? []), ["uploaded", "new-screen"]);
  assert.equal(result.omittedImages, 1);
  assert.equal(messages[1].images[0].data, "old-screen");
  assert.equal(compactImageContext(messages, { maxDesktopScreenshots: 2 }).omittedImages, 0);
  assert.throws(() => compactImageContext(messages, { maxDesktopScreenshots: -1 }), /maxDesktopScreenshots/);
});

test("desktop tool follow-ups disable hidden reasoning and finish without an extra model round", async () => {
  const requests = [];
  const selection = { model: { id: "local", provider: "ollama" } };
  const history = { start: () => "quick-task", recordModel() {}, appendMessage() {}, recordPermission() {}, complete() {} };
  const router = { chat: async request => {
    requests.push(request);
    return { selection, response: requests.length === 1
      ? { model: "local", content: "", toolCalls: [{ id: "inspect", name: "desktop_browser_read", arguments: {} }] }
      : { model: "local", content: "Done.", toolCalls: [] } };
  } };
  const tools = { definitions: () => [], execute: async () => ({ media: [{ paused: false, readyState: 4 }] }) };
  const result = await new AgentEngine(router, tools, history).run({ messages: [{ role: "user", content: "Is the video playing?" }], authorizeTool: async () => true });
  assert.equal(requests[1].reasoning, "disabled");
  assert.equal(result.response.content, "Done.");
  assert.equal(requests.length, 2);
});

for (const [command, verificationOnly] of [["Click on Song Queen Bohemian Rhapsody", true], ["Click the first video.", true], ["Click the video and then open another tab", false], ["Click one video, click another video", false], ["Click both videos", false], ["Click the login button", false]]) for (const mode of ["run", "stream"]) for (const observation of ["desktop_screenshot", "desktop_browser_read"]) {
  test(`${mode}: ${observation} verification is bounded without cutting off compound tasks: ${command}`, async () => {
    const requests = [];
    const selection = { model: { id: "local", provider: "ollama" } };
    const router = { chat: async request => {
      requests.push(request);
      const tool = requests.length === 1 ? "desktop_click_at" : requests.length === 2 ? observation : requests.length === 3 && mode === "stream" && command.endsWith(".") ? "desktop_click_at" : undefined;
      return { selection, response: { model: "local", content: tool ? "" : "Done.", toolCalls: tool ? [{ id: String(requests.length), name: tool, arguments: {} }] : [] } };
    } };
    const tools = { definitions: () => [{ name: "desktop_click_at", description: "click", inputSchema: {} }], execute: async name => name === "desktop_screenshot"
      ? { type: "agent-image-result", caption: "fresh verification screenshot", mediaType: "image/jpeg", data: "new-screen" } : name === "desktop_browser_read" ? { url: "https://www.youtube.com/watch?v=sample", media: [{ paused: false, readyState: 4 }] } : "Mouse click dispatched" };
    router.stream = async function* (request) {
      const { response } = await router.chat(request);
      if (response.content) yield { selection, chunk: { type: "text", text: response.content } };
      for (const call of response.toolCalls) yield { selection, chunk: { type: "tool-call-delta", index: 0, id: call.id, name: call.name, argumentsDelta: "{}" } };
      yield { selection, chunk: { type: "done" } };
    };
    const result = await new AgentEngine(router, tools)[mode]({ messages: [{ role: "user", content: command }], authorizeTool: async () => true }, () => {});
    assert.equal(requests.length, 3);
    if (mode === "stream" && command.endsWith(".")) assert.match(result.response.content, /could not verify/);
    if (verificationOnly) {
      assert.equal(requests[2].maxTokens, 96);
      assert.equal(requests[2].tools, undefined);
      assert.equal(requests[2].reasoning, "disabled");
      assert.match(requests[2].messages.at(-1).content, /Verify only/);
      assert.equal(requests[2].signal.aborted, false);
    } else {
      assert.equal(requests[2].signal, undefined);
      assert.equal(requests[2].maxTokens, undefined);
      assert.equal(requests[2].tools.length, 1);
    }
  });
}

for (const failedTool of ["desktop_click_at", "desktop_browser_read"]) {
  test(`failed ${failedTool} does not enter final-only verification`, async () => {
    const requests = [];
    const selection = { model: { id: "local", provider: "ollama" } };
    const router = { chat: async request => {
      requests.push(request);
      return { selection, response: { model: "local", content: "", toolCalls: requests.length <= 2 ? [{ id: String(requests.length), name: requests.length === 1 ? "desktop_click_at" : "desktop_browser_read", arguments: {} }] : [] } };
    } };
    const tools = { definitions: () => [{ name: "desktop_browser_read" }], execute: async name => name === failedTool ? { error: "denied", url: "https://example.com" } : { url: "https://example.com" } };
    await new AgentEngine(router, tools).run({ messages: [{ role: "user", content: "Click the first video" }], authorizeTool: async () => true });
    assert.equal(requests[2].maxTokens, undefined);
    assert.equal(requests[2].tools.length, 1);
    assert.equal(requests[2].signal, undefined);
  });
}

for (const mode of ["run", "stream"]) for (const cancel of [false, true]) {
  test(`${mode}: slow final media verification ${cancel ? "preserves user cancellation" : "aborts within three seconds without claiming playback"}`, { timeout: 6000 }, async () => {
    const controller = new AbortController();
    const selection = { model: { id: "cloud", provider: "compatible" } };
    let calls = 0;
    let verificationSignal;
    const events = [];
    const stored = [];
    let status;
    const history = { start: () => "slow-verification", recordModel() {}, recordPermission() {}, appendMessage(_id, message) { stored.push(message); }, complete() { status = "completed"; }, cancel() { status = "cancelled"; }, fail() { status = "failed"; } };
    const router = { chat: async request => {
      calls++;
      if (calls <= 2) return { selection, response: { model: "cloud", content: "", toolCalls: [{ id: String(calls), name: calls === 1 ? "desktop_click_at" : "desktop_screenshot", arguments: {} }] } };
      verificationSignal = request.signal;
      assert.ok(verificationSignal instanceof AbortSignal, "Final verification needs a cancellation deadline");
      if (cancel) queueMicrotask(() => controller.abort(new Error("User cancelled verification")));
      await new Promise((resolve, reject) => {
        if (request.signal.aborted) reject(request.signal.reason);
        else request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      });
    } };
    router.stream = async function* (request) {
      if (calls === 2) yield { selection, chunk: { type: "text", text: "Playback confirmed" } };
      const { response } = await router.chat(request);
      for (const call of response.toolCalls) yield { selection, chunk: { type: "tool-call-delta", index: 0, id: call.id, name: call.name, argumentsDelta: "{}" } };
      yield { selection, chunk: { type: "done" } };
    };
    const tools = { definitions: () => [], execute: async name => name === "desktop_screenshot"
      ? { type: "agent-image-result", caption: "fresh screenshot", mediaType: "image/jpeg", data: "image" } : "Mouse click dispatched" };
    const pending = new AgentEngine(router, tools, history)[mode]({ messages: [{ role: "user", content: "Click the first video" }], authorizeTool: async () => true, signal: controller.signal }, event => events.push(event));
    if (cancel) {
      await assert.rejects(pending, /User cancelled verification/);
      assert.equal(status, "cancelled");
    } else {
      const result = await pending;
      assert.match(result.response.content, /click was sent.*could not verify/i);
      assert.equal(status, "completed");
      assert.equal(stored.at(-1).content, result.response.content);
      assert.equal(controller.signal.aborted, false);
    }
    assert.equal(verificationSignal.aborted, true);
    assert.equal(calls, 3);
    assert.ok(!events.some(event => event.text?.includes("Playback confirmed")));
  });
}

const localModel = { id: "local-chat", provider: "ollama", local: true, capabilities: { tools: true, vision: false, streaming: true } };
const cloudModel = { ...localModel, id: "cloud-chat", provider: "openai", local: false };
const secrets = { get: async () => { throw new Error("Cloud credentials must not be read"); } };
const catalog = {
  listProviders: () => [{ kind: "ollama" }, { kind: "openai" }],
  listModels: () => [localModel, cloudModel]
};

test("correction suggestions are local, tool-free, and not an execution request", async t => {
  let request;
  t.mock.method(OllamaProvider.prototype, "chat", async value => {
    request = value;
    return { model: "local-chat", content: JSON.stringify({ suggestion: "Open Brave", question: "Did you mean Brave?" }), toolCalls: [] };
  });
  const controller = new AbortController();
  const result = await new ModelManagementService(catalog, secrets).suggestVoiceCorrection("Open Breiv", "openai:cloud-chat", controller.signal);
  assert.equal(result.suggestion, "Open Brave");
  assert.equal(request.model, "local-chat");
  assert.equal(request.tools, undefined);
  assert.equal(request.signal, controller.signal);
  assert.match(request.messages[0].content, /Preserve song titles/);
});

test("correction refuses cloud-only models instead of falling back", async () => {
  const service = new ModelManagementService({ ...catalog, listModels: () => [cloudModel] }, secrets);
  await assert.rejects(service.suggestVoiceCorrection("run pwd"), /local model/);
});

async function bridgeFixture(t, service = {}) {
  const token = createManagementBridgeToken();
  const bridge = new ModelManagementBridgeServer(service, token);
  const { url } = await bridge.start();
  t.after(() => bridge.close());
  const client = await ModelManagementBridgeClient.connect(url, token);
  t.after(() => client.close());
  return client;
}

test("transcription protocol tags are removed before reviewing the command", { timeout: 5000 }, async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ message: { content: "language English<asr_text>yes</asr_text>" } })));
  const client = await bridgeFixture(t);
  assert.equal(await client.request("voice.transcribe", { audioBase64: "YXVkaW8=" }), "yes");
});

test("voice correction cancellation crosses the real bridge without executing tools", { timeout: 5000 }, async t => {
  let started;
  let cancelled = false;
  const received = new Promise(resolve => { started = resolve; });
  const client = await bridgeFixture(t, { suggestVoiceCorrection: async (_transcript, _model, signal) => {
    started();
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => { cancelled = true; reject(signal.reason); }, { once: true }));
  } });
  const controller = new AbortController();
  const pending = client.request("voice.suggest", { transcript: "Open Brave" }, controller.signal);
  await received;
  controller.abort();
  await assert.rejects(pending, /cancelled/i);
  assert.equal(cancelled, true);
});

test("invalid local correction output is rejected", async t => {
  t.mock.method(OllamaProvider.prototype, "chat", async () => ({ model: "local-chat", content: "not json", toolCalls: [] }));
  await assert.rejects(new ModelManagementService(catalog, secrets).suggestVoiceCorrection("run pwd"), /Edit the text/);
});

test("large observations keep the spoken command and complete field references", () => {
  const controls = Array.from({length: 200}, (_, i) => ({role:"link", name:"Site " + i, ref:"b1:c" + i}));
  controls.push({role:"textbox", name:"Search", ref:"b1:c200"});
  const content = JSON.stringify({controls, text:"Large page ".repeat(3000)});
  const command = "Search for It's My Life";
  const context = compactTextContext([{role:"user", content:command}, ...toolTurn("desktop_browser_read", {}, content)], {contextWindow:1024});
  assert.equal(context.messages[0].content, command);
  assert.equal(JSON.parse(context.messages.at(-1).content).controls[0].ref, "b1:c200");
  assert.ok(context.estimatedInputTokens <= 697);
});

test("a repeating model cannot resend a denied Terminal command or loop indefinitely", async () => {
  let attempts = 0, rounds = 0;
  const router = {chat: async () => ({
    selection:{model:{id:"local",provider:"ollama"}},
    response:{model:"local",content:"",toolCalls:[{id:String(++rounds), name:"desktop_terminal_run", arguments:{command:"pwd"}}]}
  })};
  const tools = {definitions:()=>[], execute:async () => { attempts++; throw new Error("Denied"); }};
  const result = await new AgentEngine(router,tools).run({messages:[{role:"user",content:"Run pwd"}], authorizeTool:async()=>false});
  assert.equal(attempts, 1);
  assert.equal(rounds, 3);
  assert.match(result.messages.at(-2).content, /Denied/);
});

test("Terminal ignores saved allow and never saves a blanket approval", async () => {
  const {PermissionManager} = await import("../dist/agent/permission-manager.js");
  let prompts = 0;
  const permissions = new PermissionManager({permissionRule:()=>"allow",setPermissionRule:()=>assert.fail()}, async () => {
    prompts++;
    return {allowed:true,remember:"allow"};
  });
  await permissions.authorize("desktop_terminal_run",{command:"pwd"});
  assert.equal(prompts,1);
});
