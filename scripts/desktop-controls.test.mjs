import assert from "node:assert/strict";
import { test } from "node:test";
import { DesktopSession } from "../dist/tools/desktop/desktop-session.js";
import { createDesktopTools } from "../dist/tools/desktop/desktop-tools.js";
import { ToolRegistry } from "../dist/agent/tool-registry.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const desktopSource = await readFile(new URL("../src/tools/desktop/desktop-session.ts", import.meta.url), "utf8");
const selectWindow = desktopSource.match(/on selectWindow\(frontProcess, requestedTitle\)[\s\S]*?end selectWindow/)[0];
const windowFixture = requestedTitle => `on run
  set selected to my selectWindow({}, "${requestedTitle}")
  return fakeTitle of selected
end run
on windowList(unusedProcess)
  return {{fakeTitle:"Picture-in-Picture", fakeSubrole:"AXFloatingWindow", fakeMain:"true"}, {fakeTitle:"YouTube - Brave", fakeSubrole:"AXStandardWindow", fakeMain:"false"}}
end windowList
on textAttribute(itemValue, attributeName)
  if attributeName is "AXTitle" then return fakeTitle of itemValue
  if attributeName is "AXSubrole" then return fakeSubrole of itemValue
  if attributeName is "AXMain" then return fakeMain of itemValue
  return "false"
end textAttribute
${selectWindow}`;

for (const [requested, expected] of [["", "YouTube - Brave"], ["Picture-in-Picture", "Picture-in-Picture"]]) {
  test(`native window resolver selects '${expected}' for '${requested}' without touching live windows`, { skip: process.platform !== "darwin" }, async () => {
    const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-e", windowFixture(requested)]);
    assert.equal(stdout.trim(), expected);
  });
}

test("native window resolver reports available titles instead of guessing a partial title", { skip: process.platform !== "darwin" }, async () => {
  await assert.rejects(promisify(execFile)("/usr/bin/osascript", ["-e", windowFixture("YouTube")]), error => {
    assert.match(error.stderr, /Available windows:.*YouTube - Brave/);
    return true;
  });
});

test("native label extraction exposes a placeholder when the field has no title", { skip: process.platform !== "darwin" }, async () => {
  const labels = desktopSource.match(/on controlLabels\(elementItem\)[\s\S]*?end controlLabels/)[0];
  const script = `on run
  return my controlLabels({})
end run
on textAttribute(unusedItem, attributeName)
  if attributeName is "AXPlaceholderValue" then return "Search"
  return ""
end textAttribute
${labels}`;
  const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-e", script]);
  assert.equal(stdout.trim(), "Search");
});

test("visible browser AppleScript compiles without running a browser action", { skip: process.platform !== "darwin" || !existsSync("/Applications/Brave Browser.app") }, async () => {
  let script;
  const session = new DesktopSession(async (_command, args) => { script = args[1]; return { stdout: '123:456\n{"url":"https://example.com/","title":"Example","text":"","controls":[]}', stderr: "" }; });
  session.targetApplication = "Brave Browser";
  session.targetWindow = "Example - Brave";
  await session.readBrowser();
  const directory = await mkdtemp(join(tmpdir(), "batonai-browser-compile-"));
  try {
    await promisify(execFile)("/usr/bin/osacompile", ["-o", join(directory, "browser.scpt"), "-e", script]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("preparation resolves a real main-window title before approval", async () => {
  const calls = [];
  const session = new DesktopSession();
  session.runScript = async args => { calls.push(args); return args[0] === "exists" ? "Brave Browser" : "YouTube - Brave"; };
  const prepared = await session.prepare("Brave");
  assert.deepEqual(calls.at(-1), ["window", "Brave Browser", ""]);
  assert.equal(prepared.targetWindow, "YouTube - Brave");
});

test("native errors preserve the actionable stderr instead of dumping script source", { skip: process.platform !== "darwin" }, async () => {
  const session = new DesktopSession(async () => { throw Object.assign(new Error("Command failed: osascript -e HUGE SCRIPT"), { stderr: "Requested window was not found. Available windows: YouTube - Brave (1004)" }); });
  await assert.rejects(session.prepare("Brave"), error => {
    assert.match(error.message, /Available windows: YouTube - Brave/);
    assert.doesNotMatch(error.message, /HUGE SCRIPT/);
    return true;
  });
});

test("filling is a separate permission-gated action with exact user text", async () => {
  const session = new DesktopSession();
  session.runScript = async args => args[0] === "exists" ? "Brave Browser" : "YouTube - Brave";
  const actions = [];
  session.runTargetScript = async (action, args) => { actions.push([action, ...args]); return "Filled and verified"; };
  const registry = new ToolRegistry();
  for (const tool of createDesktopTools(session)) registry.register(tool);
  await assert.rejects(registry.execute("desktop_fill", { application: "Brave", role: "text field", name: "Search", text: "It's My Life" }, async () => false), /Permission denied/);
  assert.equal(actions.length, 0);
  assert.equal(await registry.execute("desktop_fill", { application: "Brave", role: "text field", name: "Search", text: "It's My Life" }, async (_name, input) => {
    assert.equal(input.targetWindow, "YouTube - Brave");
    assert.equal(input.text, "It's My Life");
    return true;
  }), "Filled and verified");
  assert.deepEqual(actions, [["fill", "text field", "Search", "It's My Life"]]);
});
