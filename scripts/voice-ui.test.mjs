import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const executablePath = process.env.BATONAI_CHROMIUM_EXECUTABLE ?? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";

const html = '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module">__HARNESS__</script></body></html>';

const modelsHarness = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '/src/App.tsx';
import '/src/styles.css';
createRoot(document.getElementById('root')).render(React.createElement(App));
`;

const harness = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AgentView } from '/src/AgentView.tsx';
import '/src/styles.css';
window.voiceQueue = [];
window.requests = [];
window.saved = [];
const histories = new Map();
const client = {
  async request(method, params) {
    if (method === 'task.list' && window.holdRefresh) {
      window.refreshPending = true;
      return new Promise(resolve => { window.releaseRefresh = () => { window.refreshPending = false; resolve([]); }; });
    }
    if (method === 'task.list' || method === 'permission.rules') return [];
    if (method === 'task.get') return histories.get(params.id);
    if (method === 'voice.suggest') return { suggestion: 'Open Brave and search for Odlučila tetka', question: 'Is this the song you meant?' };
    if (method === 'voice.transcribe') {
      const value = window.voiceQueue.shift();
      if (value === '__deferred__') return new Promise(resolve => { window.releaseTranscript = resolve; });
      return value;
    }
    throw new Error('Unexpected RPC: ' + method);
  },
  async requestStream(params, onEvent) {
    window.requests.push(structuredClone(params));
    const taskId = 'task-' + window.requests.length;
    onEvent({ type: 'task', taskId });
    onEvent({ type: 'progress', phase: 'execute', round: 1, tool: 'desktop_open_application' });
    if (window.holdAgent) await new Promise(resolve => { window.releaseAgent = resolve; });
    const messages = [...params.messages,
      { role: 'assistant', content: '', toolCalls: [{ id: taskId, name: 'desktop_open_application', arguments: { application: 'Brave Browser' } }] },
      { role: 'tool', name: 'desktop_open_application', toolCallId: taskId, content: 'Opened Brave Browser' },
      { role: 'assistant', content: 'Done' }
    ];
    histories.set(taskId, { messages });
    if (window.failNext) { window.failNext = false; throw new Error('simulated interrupted task'); }
    return { messages, taskId, model: models[0], response: { content: 'Done', toolCalls: [], model: 'test' } };
  }
};
const models = [{ id: 'test', provider: 'ollama', local: true, capabilities: { tools: true, streaming: true, vision: false } }];
function Harness() {
  const [conversation, setConversation] = useState([]);
  const [settings, setSettings] = useState(false);
  return settings ? React.createElement('button', { onClick: () => setSettings(false) }, 'Back to agent') :
    React.createElement('div', { className: 'app-shell compact-agent', style: { height: '100vh' } },
      React.createElement('main', { className: 'main-content' }, React.createElement(AgentView, {
        client, models, preferredModelId: '', onPreferredModelChange() {}, onError(error) { window.lastError = error; },
        onOpenModels() { setSettings(true); }, onCompactHeightChange(height) { window.compactHeight = height; },
        initialMessages: conversation, onMessagesChange(messages) { window.saved = messages; setConversation(messages); }
      })));
}
createRoot(document.getElementById('root')).render(React.createElement(Harness));
`;

test("OpenRouter free preset requires explicit saves and uses cloud-only catalog settings", { skip: !existsSync(executablePath), timeout: 30000 }, async t => {
  const server = await createServer({
    configFile: false, root: fileURLToPath(new URL("../frontend", import.meta.url)), logLevel: "error",
    server: { host: "127.0.0.1", port: 0 }, optimizeDeps: { include: ["react", "react-dom/client"] },
    plugins: [{ name: "models-test-page", configureServer(vite) {
      vite.middlewares.use("/__models_test", async (req, res, next) => {
        if (req.url?.includes("html-proxy")) { next(); return; }
        res.setHeader("content-type", "text/html");
        res.end(await vite.transformIndexHtml("/__models_test", html.replace("__HARNESS__", modelsHarness)));
      });
    } }]
  });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*management-bridge-client*", route => route.fulfill({ contentType: "application/javascript", body: `
    window.rpcCalls = [];
    const providers = [{ kind: 'compatible', baseUrl: 'http://127.0.0.1:1234/v1' }];
    const models = [];
    export class ModelManagementBridgeClient {
      static async connect() { return new ModelManagementBridgeClient(); }
      onPermissionRequest() { return () => {}; }
      onPermissionCancelled() { return () => {}; }
      close() {}
      async request(method, params) {
        window.rpcCalls.push({ method, params });
        if (method === 'snapshot.get') return { models: [...models], providers: [] };
        if (method === 'provider.list') return [...providers];
        if (method === 'provider.save') { providers.splice(0, providers.length, params); return; }
        if (method === 'credential.save') return;
        if (method === 'provider.check') return { provider: 'compatible', status: 'connected', availableModelIds: ['paid/model'] };
        if (method === 'model.save') { models.push(params); return; }
        throw new Error('Unexpected RPC: ' + method);
      }
    }
  ` }));
  await page.route("**/*@tauri-apps_api_core*", route => route.fulfill({ contentType: "application/javascript", body: "export async function invoke() { return { url: 'ws://test', token: 'test' }; }" }));
  await page.route("**/*@tauri-apps_api_window*", route => route.fulfill({ contentType: "application/javascript", body: "export class LogicalPosition {} export class LogicalSize {} export async function currentMonitor() { return null; } export function getCurrentWindow() { return new Proxy({}, { get: () => async () => {} }); }" }));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__models_test`);
  await page.getByRole("button", { name: "Try OpenRouter free", exact: true }).click();
  assert.equal(await page.locator("#provider-connection input").first().inputValue(), "https://openrouter.ai/api/v1");
  assert.equal(await page.locator("#model-catalog-form input[list]").inputValue(), "openrouter/free");
  assert.equal(await page.getByRole("checkbox", { name: "Local endpoint" }).isChecked(), false);
  for (const name of ["Vision", "Tool calling", "Streaming"]) assert.equal(await page.locator("label.capability").filter({ hasText: name }).locator("input").isChecked(), true);
  await page.getByText("Saving replaces the existing OpenAI-compatible endpoint", { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.rpcCalls.filter(call => /save|check/.test(call.method)).length), 0);
  await page.locator('input[type="password"]').fill("synthetic-test-key");
  await page.getByRole("button", { name: "Save settings", exact: true }).click();
  await page.locator(".advanced-model-controls").getByText("OpenAI compatible settings saved.", { exact: false }).waitFor();
  assert.equal(await page.locator('input[type="password"]').inputValue(), "");
  await page.getByRole("button", { name: "Test connection", exact: true }).click();
  await page.locator(".advanced-model-controls").getByText("Found 1 model(s).", { exact: false }).waitFor();
  assert.equal(await page.locator("#model-catalog-form input[list]").inputValue(), "openrouter/free");
  await page.getByRole("button", { name: "Add to model catalog", exact: false }).click();
  await page.locator(".advanced-model-controls").getByText("Added openrouter/free to the model catalog.", { exact: false }).waitFor();
  const calls = await page.evaluate(() => window.rpcCalls);
  assert.deepEqual(calls.find(call => call.method === "provider.save").params, { kind: "compatible", baseUrl: "https://openrouter.ai/api/v1" });
  assert.deepEqual(calls.find(call => call.method === "credential.save").params, { provider: "compatible", value: "synthetic-test-key" });
  const model = calls.find(call => call.method === "model.save").params;
  assert.equal(model.id, "openrouter/free");
  assert.equal(model.provider, "compatible");
  assert.equal(model.local, false);
  assert.deepEqual(model.capabilities, { vision: true, tools: true, streaming: true, contextWindow: undefined });
  assert.deepEqual(errors, []);
});

test("voice review, correction, execution, and follow-up context work in the React UI", { skip: !existsSync(executablePath), timeout: 45000 }, async t => {
  const root = fileURLToPath(new URL("../frontend", import.meta.url));
  const server = await createServer({
    configFile: false, root, logLevel: "error", server: { host: "127.0.0.1", port: 0 },
    optimizeDeps: { include: ["react", "react-dom/client"] },
    plugins: [{ name: "voice-test-page", configureServer(vite) {
      vite.middlewares.use("/__voice_test", async (req, res, next) => {
        if (req.url?.includes("html-proxy")) { next(); return; }
        res.setHeader("content-type", "text/html");
        res.end(await vite.transformIndexHtml("/__voice_test", html.replace("__HARNESS__", harness)));
      });
    } }]
  });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/src/voice/local-voice-recorder*", route => route.fulfill({ contentType: "application/javascript", body: `export async function startLocalVoiceCapture(callback) { window.speechEnd = callback; window.captureOn = true; return { async stop() { window.captureOn = false; return 'YXVkaW8='; }, async cancel() { window.captureOn = false; } }; }` }));
  const address = server.httpServer.address();
  await page.goto(`http://127.0.0.1:${address.port}/__voice_test`);
  await page.waitForFunction(() => document.getElementById('root')?.childElementCount > 0, undefined, { timeout: 5000 }).catch(() => assert.fail(`UI startup errors: ${errors.join('; ')}`));
  const start = () => page.getByRole("button", { name: "Start voice conversation", exact: true }).click();
  const speak = async text => {
    await page.waitForFunction(() => window.captureOn);
    await page.evaluate(value => { window.voiceQueue.push(value); window.speechEnd(); }, text);
  };
  const reviewed = async () => {
    await page.getByText("Confirm this command by voice.", { exact: true }).waitFor();
    const menu = page.locator(".voice-review-menu");
    if (!await menu.getAttribute("open") && !await menu.evaluate(el => el.open)) {
      assert.equal(await page.getByRole("button", { name: "Yes", exact: true }).isVisible(), false);
      await page.getByLabel("Voice options").click();
    }
    await page.getByRole("button", { name: "Yes", exact: true }).waitFor();
  };
  await start();
  await speak("Open the wrong app");
  await reviewed();
  await page.waitForTimeout(2100);
  assert.equal(await page.evaluate(() => window.requests.length), 0);
  await speak("no");
  await page.getByText("What should I change?", { exact: false }).waitFor();
  await speak("yes");
  await page.waitForFunction(() => window.captureOn);
  assert.equal(await page.evaluate(() => window.requests.length), 0);
  await speak("Open Brave and search for Odlučila tetka");
  await reviewed();
  await speak("yes");
  await page.waitForFunction(() => window.requests.length === 1 && window.captureOn);
  await speak("now fill that field with this text");
  await reviewed();
  await page.getByRole("button", { name: "Yes", exact: true }).click();
  await page.waitForFunction(() => window.requests.length === 2 && window.captureOn);
  const followup = await page.evaluate(() => window.requests[1].messages);
  assert.ok(followup.some(message => message.content === "Open Brave and search for Odlučila tetka"));
  assert.ok(followup.some(message => message.name === "desktop_open_application" && message.role === "tool"));
  assert.equal(followup.at(-1).content, "now fill that field with this text");
  await speak("wrong text");
  await reviewed();
  await page.getByRole("button", { name: "Suggest correction locally" }).click();
  await page.getByText("Local suggestion: Is this the song you meant?").waitFor();
  assert.equal(await page.evaluate(() => window.requests.length), 2);
  await speak("__deferred__");
  await page.waitForFunction(() => typeof window.releaseTranscript === 'function');
  await page.getByRole("button", { name: "Repeat", exact: true }).click();
  await page.evaluate(() => window.releaseTranscript('yes'));
  await page.waitForFunction(() => window.captureOn);
  assert.equal(await page.evaluate(() => window.requests.length), 2);
  await speak("new command");
  await reviewed();
  await page.getByRole("button", { name: "Edit text", exact: true }).click();
  await page.getByRole("textbox", { name: "Edit recognized command" }).fill("corrected command");
  await page.getByRole("button", { name: "Review edited command" }).click();
  assert.equal(await page.evaluate(() => window.requests.length), 2);
  await speak("continue");
  await page.waitForFunction(() => window.requests.length === 3 && window.captureOn);
  assert.equal(await page.evaluate(() => window.requests[2].messages.at(-1).content), "corrected command");
  await page.getByRole("button", { name: "Open AI Models" }).click();
  await page.getByRole("button", { name: "Back to agent" }).click();
  await start();
  await speak("click that button");
  await reviewed();
  await page.evaluate(() => { window.failNext = true; });
  await speak("yes");
  await page.waitForFunction(() => window.requests.length === 4 && window.captureOn);
  assert.ok(await page.evaluate(() => window.saved.some(message => message.role === 'tool' && message.toolCallId === 'task-4')));
  assert.ok(await page.evaluate(() => window.requests[3].messages.some(message => message.content === 'corrected command')));
  assert.ok(await page.evaluate(() => window.compactHeight >= 116));
  await speak("click the first video");
  await reviewed();
  await page.evaluate(() => { window.holdRefresh = true; window.holdAgent = true; });
  await speak("yes");
  await page.waitForFunction(() => typeof window.releaseAgent === 'function');
  assert.equal(await page.getByRole("textbox", { name: "Command for BatonAI" }).inputValue(), "click the first video");
  await page.getByText("Running open application", { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.compact-progress time')?.textContent !== "0:00");
  assert.equal(await page.getByRole("button", { name: "Stop task (Esc)", exact: true }).isVisible(), false);
  assert.equal(await page.evaluate(() => window.captureOn), false);
  await page.evaluate(() => { window.holdAgent = false; window.releaseAgent(); });
  await page.waitForFunction(() => window.refreshPending && window.captureOn, undefined, { timeout: 3000 });
  assert.equal(await page.getByRole("textbox", { name: "Command for BatonAI" }).inputValue(), "");
  assert.equal(await page.locator(".compact-progress").count(), 0);
  await page.evaluate(() => { window.holdRefresh = false; window.releaseRefresh(); });
  assert.deepEqual(errors, []);
});
