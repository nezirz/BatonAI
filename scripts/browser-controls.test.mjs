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
<p id="result"></p>
<a href="/channel">Channel</a>
<section style="display:flex;flex-direction:column">
  <a href="/watch?v=second" style="order:2">Second video</a>
  <a href="/watch?v=first" style="order:1">First video</a>
</section>
<video width="160" height="90"></video><script>
window.inputEvents = 0; window.changeEvents = 0; window.submissions = 0; window.videoClicks = [];
document.querySelectorAll('a').forEach(link => link.addEventListener('click', event => { event.preventDefault(); window.videoClicks.push(link.href); }));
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
  const fixture = async (application = "Brave") => {
    await page.goto(origin);
    const windowTitle = application === "Safari" ? "Search fixture" : "Search fixture - Brave";
    const calls = [];
    const session = new DesktopSession(async (_command, args) => {
      calls.push(args);
      assert.match(args[1], application === "Safari" ? /do JavaScript/ : /execute browserTab javascript/);
      assert.match(args[1], /browser window or tab changed/);
      assert.equal(args.at(-2), windowTitle);
      assert.ok(args.at(-1) === "" || args.at(-1) === "123");
      const javascript = args[3];
      const result = await page.evaluate(javascript);
      return { stdout: `123\n${result}`, stderr: "" };
    });
    session.runScript = async args => args[0] === "exists" ? args[1] : args[2] || windowTitle;
    const registry = new ToolRegistry();
    for (const tool of createDesktopTools(session)) registry.register(tool);
    const run = (name, input = {}, authorize = async () => true) => registry.execute(name, { application, ...input }, authorize);
    return { session, run, calls };
  };

  await t.test("open shadow fields, icon buttons and same-origin frame controls", async () => {
    const { run } = await fixture();
    await page.evaluate(() => {
      const root = document.body.appendChild(document.createElement("div")).attachShadow({mode:"open"});
      root.innerHTML = '<label id="q">Find music</label><input role="searchbox" aria-labelledby="q"><button><svg width="20" height="16"><title>Listen</title></svg></button>';
      root.querySelector("button").onclick = () => window.playClicks = (window.playClicks || 0) + 1;
      const frame = document.body.appendChild(document.createElement("iframe"));
      frame.contentDocument.body.innerHTML = '<input placeholder="City"><input type="submit" value="Choose"><input role="textbox" type="password" aria-label="Secret">';
    });
    const find = async query => (await run("desktop_browser_read", {query})).controls;
    assert.deepEqual(await find("Secret"), []);
    const [field] = await find("MUSIC");
    await run("desktop_browser_fill", {ref:field.ref, text:"Björk"});
    assert.equal(await page.getByRole("searchbox").inputValue(), "Björk");
    await run("desktop_browser_click", {ref:(await find("Listen"))[0].ref});
    assert.equal(await page.evaluate(() => window.playClicks), 1);
    const [city] = await find("City");
    assert.ok(city.rect.y > 100);
    await run("desktop_browser_fill", {ref:city.ref, text:"Sarajevo"});
    assert.equal(await page.frameLocator("iframe").getByPlaceholder("City").inputValue(), "Sarajevo");
    assert.equal((await find("Choose"))[0].role, "button");
  });

  await t.test("visible text matches even when an accessible label differs", async () => {
    const { run } = await fixture();
    const result = await run("desktop_browser_read", {query:"Go"});
    const button = result.controls.find(c => c.visibleText === "Go");
    assert.equal(button.name, "Search");
    await run("desktop_browser_click", {ref:button.ref}, async (_, input) => {
      assert.equal(input.control.visibleText, "Go");
      return true;
    });
    assert.equal(await page.evaluate(() => window.submissions), 1);
  });

  await t.test("a newly covered button is rejected and omitted on refresh", async () => {
    const { run } = await fixture();
    const read = () => run("desktop_browser_read", {query:"Search"});
    const button = (await read()).controls.find(c => c.role === "button");
    await page.evaluate(() => {
      document.body.appendChild(document.createElement("div")).style.cssText = "position:fixed;inset:0;z-index:999";
    });
    await assert.rejects(run("desktop_browser_click", {ref:button.ref}), /control changed/);
    assert.deepEqual((await read()).controls, []);
    assert.equal(await page.evaluate(() => window.submissions), 0);
  });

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

  for (const application of ["Brave", "Safari"]) await t.test(`${application} exposes video destinations in visual order and clicks the first result once`, async () => {
    const { run } = await fixture(application);
    const observation = await run("desktop_browser_read");
    const videos = observation.controls.filter(control => control.href?.includes("/watch?"));
    assert.deepEqual(videos.map(control => control.name), ["First video", "Second video"]);
    assert.ok(videos[0].rect.y < videos[1].rect.y);
    assert.ok(videos[0].visualOrder < videos[1].visualOrder);
    assert.equal(observation.media[0].paused, true);
    await run("desktop_browser_click", { ref: videos[0].ref }, async (_name, input) => {
      assert.equal(input.control.href, `${origin}/watch?v=first`);
      return true;
    });
    assert.deepEqual(await page.evaluate(() => window.videoClicks), [`${origin}/watch?v=first`]);
    await assert.rejects(run("desktop_browser_click", { ref: videos[0].ref }), /Stale browser reference/);
  });

  await t.test("layout changes invalidate a positional result reference before clicking", async () => {
    const { run } = await fixture();
    const observation = await run("desktop_browser_read");
    const first = observation.controls.find(control => control.name === "First video");
    await page.locator('a[href="/watch?v=first"]').evaluate(element => { element.style.order = "3"; });
    await assert.rejects(run("desktop_browser_click", { ref: first.ref }), /control changed/);
    assert.deepEqual(await page.evaluate(() => window.videoClicks), []);
  });

  await t.test("reloading the same URL invalidates references even with the same window and tab index", async () => {
    const { run } = await fixture("Safari");
    const observation = await run("desktop_browser_read");
    const first = observation.controls.find(control => control.name === "First video");
    await page.reload();
    await assert.rejects(run("desktop_browser_click", { ref: first.ref }), /document or tab changed/);
    assert.deepEqual(await page.evaluate(() => window.videoClicks), []);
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
