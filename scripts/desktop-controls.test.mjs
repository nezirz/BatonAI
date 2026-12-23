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
import { createContext, runInContext } from "node:vm";

const desktopSource = await readFile(new URL("../src/tools/desktop/desktop-session.ts", import.meta.url), "utf8");
const pointerScript = desktopSource.match(/const POINTER_SCRIPT = String.raw`([\s\S]*?)`;/)[1];
const pointerFixture = ({ bounds = [0, 24, 1024, 640], trusted = true, frontmost = true, failDown = false } = {}) => {
  const posts = [];
  const cg = {
    kCGEventLeftMouseDown: "down", kCGEventLeftMouseUp: "up", kCGMouseButtonLeft: "left", kCGMouseEventClickState: "clickState", kCGHIDEventTap: "hid",
    AXIsProcessTrusted: () => trusted,
    CGPointMake: (x, y) => ({ x, y }),
    CGEventCreateMouseEvent: (_source, type, point, button) => ({ type, point, button }),
    CGEventSetIntegerValueField: (event, field, value) => { event[field] = value; },
    CGEventPost: (_tap, event) => { posts.push(event); if (failDown && event.type === "down") throw new Error("failed to post down event"); }
  };
  const process = { exists: () => true, frontmost: () => frontmost, windows: { whose: ({ name }) => () => name === "YouTube" ? [{ position: () => bounds.slice(0, 2), size: () => bounds.slice(2) }] : [] } };
  const context = createContext({ ObjC: { import() {} }, $: cg, Application: () => ({ processes: { byName: () => process } }) });
  runInContext(pointerScript, context);
  return { posts, click: (expected = bounds.join(","), x = "0.35", y = "0.3") => context.run(["Safari", "YouTube", expected, x, y]) };
};

test("coordinate fallback dispatches native mouse down/up at the screenshot-relative point", () => {
  const fixture = pointerFixture();
  assert.match(fixture.click(), /does not verify navigation or playback/);
  assert.deepEqual(fixture.posts.map(event => event.type), ["down", "up"]);
  assert.deepEqual(fixture.posts[0].point, { x: 358, y: 215 });
  assert.equal(fixture.posts[0].clickState, 1);
  const secondaryDisplay = pointerFixture({ bounds: [-800, 200, 800, 600] });
  secondaryDisplay.click("-800,200,800,600", "0.5", "0.5");
  assert.deepEqual(secondaryDisplay.posts[0].point, { x: -401, y: 499 });
});

test("native pointer rejects changed bounds, missing permission, wrong focus, and invalid coordinates", () => {
  for (const [options, args, error] of [
    [{}, ["1,24,1024,640"], /moved or resized/],
    [{ trusted: false }, [], /Accessibility permission/],
    [{ frontmost: false }, [], /not frontmost/],
    [{}, ["0,24,1024,640", "1.1"], /Invalid window-relative/]
  ]) {
    const fixture = pointerFixture(options);
    assert.throws(() => fixture.click(...args), error);
    assert.equal(fixture.posts.length, 0);
  }
});

test("native pointer attempts mouse up even if posting mouse down fails", () => {
  const fixture = pointerFixture({ failDown: true });
  assert.throws(() => fixture.click(), /failed to post down/);
  assert.equal(fixture.posts.at(-1).type, "up");
});

test("coordinate tool uses the native pointer and consumes its screenshot", async () => {
  const calls = [];
  const session = new DesktopSession(async (_command, args) => { calls.push(args); return { stdout: "Native mouse dispatched", stderr: "" }; });
  session.runScript = async args => args[0] === "exists" ? "Safari" : args[0] === "window" ? "YouTube" : "0,24,1024,640";
  await session.prepare("Safari");
  session.lastScreenshot = { application: "Safari", window: "YouTube", bounds: "0,24,1024,640" };
  await session.clickAt(0.35, 0.3);
  assert.deepEqual(calls[0].slice(0, 3), ["-l", "JavaScript", "-e"]);
  assert.deepEqual(calls[0].slice(-5), ["Safari", "YouTube", "0,24,1024,640", "0.35", "0.3"]);
  assert.equal(session.lastScreenshot, undefined);
  await assert.rejects(session.clickAt(0.35, 0.3), /screenshot/);
});

test("native CoreGraphics event factory works without posting a live click", { skip: process.platform !== "darwin" }, async () => {
  const factory = pointerScript.slice(0, pointerScript.indexOf("function run(argv)"));
  const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-l", "JavaScript", "-e", `${factory}\nString(mouseEvents($.CGPointMake(0, 0)).length);`]);
  assert.equal(stdout.trim(), "2");
});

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
  const session = new DesktopSession(async (_command, args) => { script = args[1]; return { stdout: '123:456\n{"url":"https://example.com/","title":"Example","text":"","documentId":42,"media":[],"controls":[]}', stderr: "" }; });
  session.targetApplication = "Brave Browser";
  session.targetWindow = "Example - Brave";
  await session.readBrowser();
  const directory = await mkdtemp(join(tmpdir(), "batonai-browser-compile-"));
  try {
    await promisify(execFile)("/usr/bin/osacompile", ["-o", join(directory, "browser.scpt"), "-e", script]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Safari page automation uses Safari's JavaScript command without tab id assumptions", { skip: process.platform !== "darwin" || !existsSync("/Applications/Safari.app") }, async () => {
  let script;
  const session = new DesktopSession(async (_command, args) => { script = args[1]; return { stdout: '123:safari:1\n{"url":"https://example.com/","title":"Example","text":"","documentId":42,"media":[],"controls":[]}', stderr: "" }; });
  session.targetApplication = "Safari";
  session.targetWindow = "Example";
  await session.readBrowser();
  assert.match(script, /do JavaScript/);
  assert.match(script, /current tab/);
  assert.doesNotMatch(script, /id of browserTab/);
  const directory = await mkdtemp(join(tmpdir(), "batonai-safari-compile-"));
  try {
    await promisify(execFile)("/usr/bin/osacompile", ["-o", join(directory, "safari.scpt"), "-e", script]);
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
