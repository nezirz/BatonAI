import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright-core";
import { DesktopSession } from "../dist/tools/desktop/desktop-session.js";
import { createDesktopTools } from "../dist/tools/desktop/desktop-tools.js";
import { ToolRegistry } from "../dist/agent/tool-registry.js";

const executablePath = process.env.BATONAI_CHROMIUM_EXECUTABLE ?? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
const html = `<!doctype html><title>Search fixture</title>
<form id="search-form"><input id="song" placeholder="Search"><button aria-label="Search">Go</button></form>
<input style="display:none" placeholder="Search"><input type="password" aria-label="Secret">
<input aria-label="Read only" readonly><input aria-labelledby="field-label"><label id="field-label">Artist</label>
<p id="result"></p><script>
window.inputEvents = 0; window.changeEvents = 0; window.submissions = 0;
document.getElementById('song').addEventListener('input', () => window.inputEvents++);
document.getElementById('song').addEventListener('change', () => window.changeEvents++);
document.getElementById('search-form').addEventListener('submit', event => {
  event.preventDefault(); window.submissions++;
  document.getElementById('result').textContent = 'Results for ' + document.getElementById('song').value;
});
</script>`;

test("visible-browser control actions work on real HTML without touching the user's browser", { skip: !existsSync(executablePath), timeout: 30000 }, async t => {
  const server = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(html); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fixture = async () => {
    await page.goto(origin);
    const calls = [];
    const session = new DesktopSession(async (_command, args) => {
      calls.push(args);
      assert.match(args[1], /execute browserTab javascript/);
      assert.match(args[1], /browser window or tab changed/);
      assert.equal(args.at(-2), "Search fixture - Brave");
      assert.ok(args.at(-1) === "" || args.at(-1) === "123");
      const javascript = args[3];
      const result = await page.evaluate(javascript);
      return { stdout: `123\n${result}`, stderr: "" };
    });
    session.runScript = async args => args[0] === "exists" ? args[1] : args[2] || "Search fixture - Brave";
    const registry = new ToolRegistry();
    for (const tool of createDesktopTools(session)) registry.register(tool);
    const run = (name, input = {}, authorize = async () => true) => registry.execute(name, { application: "Brave", ...input }, authorize);
    return { session, run, calls };
  };

  await t.test("placeholder-only Search field is filled, verified and submitted once", async () => {
    const { run } = await fixture();
    let observation = await run("desktop_browser_read");
    const field = observation.controls.find(control => control.role === "textbox" && control.placeholder === "Search");
    assert.equal(field.name, "Search");
    assert.equal(observation.controls.filter(control => control.placeholder === "Search").length, 1);
    assert.equal(observation.controls.some(control => control.name === "Secret"), false);
    assert.ok(observation.controls.some(control => control.name === "Artist"));
    const originalButton = observation.controls.find(control => control.role === "button" && control.name === "Search");
    const result = await run("desktop_browser_fill", { ref: field.ref, text: "It's My Life" }, async (_name, input) => {
      assert.equal(input.control.placeholder, "Search");
      assert.equal(input.pageUrl, `${origin}/`);
      assert.equal(input.targetWindow, "Search fixture - Brave");
      return true;
    });
    assert.equal(result.verified, true);
    assert.equal(await page.locator("#song").inputValue(), "It's My Life");
    assert.equal(await page.evaluate(() => window.submissions), 0);
    await assert.rejects(run("desktop_browser_click", { ref: originalButton.ref }), /Stale browser reference/);
    observation = await run("desktop_browser_read");
    const button = observation.controls.find(control => control.role === "button" && control.name === "Search");
    await run("desktop_browser_click", { ref: button.ref });
    assert.equal(await page.locator("#result").innerText(), "Results for It's My Life");
    assert.deepEqual(await page.evaluate(() => [window.inputEvents, window.changeEvents, window.submissions]), [1, 1, 1]);
    await assert.rejects(run("desktop_browser_click", { ref: button.ref }), /Stale browser reference/);
    assert.equal(await page.evaluate(() => window.submissions), 1);
  });

  await t.test("an existing search term can be cleared and verified without submission", async () => {
    const { run } = await fixture();
    await page.locator("#song").fill("old query");
    const observation = await run("desktop_browser_read");
    const field = observation.controls.find(control => control.placeholder === "Search");
    const result = await run("desktop_browser_fill", { ref: field.ref, text: "" });
    assert.equal(result.verified, true);
    assert.equal(await page.locator("#song").inputValue(), "");
    assert.equal(await page.evaluate(() => window.submissions), 0);
  });

  await t.test("permission denial sends no JavaScript mutation", async () => {
    const { run, calls } = await fixture();
    const observation = await run("desktop_browser_read");
    const field = observation.controls.find(control => control.placeholder === "Search");
    await assert.rejects(run("desktop_browser_fill", { ref: field.ref, text: "It's My Life" }, async () => false), /Permission denied/);
    assert.equal(calls.length, 1);
    assert.equal(await page.locator("#song").inputValue(), "");
  });

  await t.test("a manually changed field invalidates the old observation", async () => {
    const { run } = await fixture();
    const observation = await run("desktop_browser_read");
    const field = observation.controls.find(control => control.placeholder === "Search");
    await page.locator("#song").fill("user's newer text");
    await assert.rejects(run("desktop_browser_fill", { ref: field.ref, text: "old request" }), /control changed/);
    assert.equal(await page.locator("#song").inputValue(), "user's newer text");
  });

  await t.test("navigation invalidates references even when the new page looks identical", async () => {
    const { run } = await fixture();
    const observation = await run("desktop_browser_read");
    const field = observation.controls.find(control => control.placeholder === "Search");
    await page.goto(`${origin}/another-page`);
    await assert.rejects(run("desktop_browser_fill", { ref: field.ref, text: "It's My Life" }), /page changed/);
    assert.equal(await page.locator("#song").inputValue(), "");
  });

  await t.test("switching desktop windows rejects references before running browser code", async () => {
    const { session, calls } = await fixture();
    await session.prepare("Brave");
    const observation = await session.readBrowser();
    const field = observation.controls.find(control => control.placeholder === "Search");
    await session.prepare("Brave", "Different window");
    await assert.rejects(session.browserControl("fill", field.ref, "It's My Life"), /Stale browser reference/);
    assert.equal(calls.length, 1);
  });

  await t.test("a field replaced during input is not falsely reported as verified", async () => {
    const { run } = await fixture();
    await page.evaluate(() => {
      const field = document.getElementById('song');
      field.addEventListener('input', () => field.replaceWith(field.cloneNode(true)), { once: true });
    });
    const observation = await run("desktop_browser_read");
    const field = observation.controls.find(control => control.placeholder === "Search");
    await assert.rejects(run("desktop_browser_fill", { ref: field.ref, text: "It's My Life" }), /field was replaced/);
    assert.equal(await page.evaluate(() => window.submissions), 0);
  });

  await t.test("read-only controls reject filling and arbitrary text stays data", async () => {
    const { run } = await fixture();
    let observation = await run("desktop_browser_read");
    const readonly = observation.controls.find(control => control.name === "Read only");
    await assert.rejects(run("desktop_browser_fill", { ref: readonly.ref, text: "new value" }), /read-only/);
    observation = await run("desktop_browser_read");
    const field = observation.controls.find(control => control.placeholder === "Search");
    const text = "It's My Life \"); window.injected = true; //";
    await run("desktop_browser_fill", { ref: field.ref, text });
    assert.equal(await page.locator("#song").inputValue(), text);
    assert.equal(await page.evaluate(() => window.injected), undefined);
  });
});
