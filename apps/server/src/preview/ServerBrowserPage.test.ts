import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import * as NodeEvents from "node:events";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A real browser loads its page from this server, outside the Effect runtime.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeVM from "node:vm";

import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import {
  readPreviewAccessibility,
  watchPreviewAccessibility,
} from "./ServerBrowserAccessibility.ts";
import { SessionControl } from "./SessionControl.ts";

describe("snapshot deadline diagnostics", () => {
  const never = () => new Promise<never>(() => {});
  const stalledSnapshot = async (options: {
    readonly stalled?: "metrics";
    readonly page?: Partial<Record<keyof Page, unknown>>;
    readonly advanceMs: number;
  }) => {
    vi.useFakeTimers();
    try {
      const frame = {};
      const page = {
        viewportSize: () => ({ width: 1280, height: 800 }),
        mainFrame: () => frame,
        frames: () => [frame],
        on: () => {},
        evaluate: async () => ({
          url: "about:blank",
          title: "",
          loading: false,
          visibleText: "",
        }),
        ariaSnapshot: async () => "",
        ...options.page,
      } as unknown as Page;
      const cdp = {
        send: async (method: string) => {
          if (options.stalled === "metrics") return never();
          if (method === "Page.captureScreenshot") return { data: "" };
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
          if (method === "Runtime.evaluate") return { result: { value: [] } };
          throw new Error(`Unexpected command: ${method}`);
        },
      } as unknown as CDPSession;
      const captured = ServerBrowserPage.snapshot({
        page,
        cdp,
        renderScale: options.stalled === "metrics" ? "display" : 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(options.advanceMs);
      return await captured;
    } finally {
      vi.useRealTimers();
    }
  };

  it("identifies a stalled metrics read", async () => {
    expect(await stalledSnapshot({ stalled: "metrics", advanceMs: 10_000 })).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000, pendingStages: ["metrics"] },
    });
  });
});

describe("server browser capture deadlines", () => {
  it("releases control after an unanswered capture and ignores its late reply", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const captured = Promise.withResolvers<{ data: string }>();
      const send = vi.fn(async (method: string) =>
        method === "Page.captureScreenshot"
          ? captured.promise
          : { result: { value: "still responsive" } },
      );
      const cdp = { send } as unknown as CDPSession;
      const control = new SessionControl("agent");
      let outcome: unknown;
      const capture = control
        .agent("agent", () => ServerBrowserPage.captureViewport(cdp, { format: "png" }))
        .catch((cause: unknown) => {
          outcome = cause;
        });
      const evaluation = control.agent("agent", () =>
        ServerBrowserPage.evaluate(
          new NodeEvents.EventEmitter() as unknown as Page,
          cdp,
          { expression: "document.title" },
          1_000,
        ),
      );

      await vi.advanceTimersByTimeAsync(3_000);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("not producing screenshot frames"),
      });
      await capture;
      expect(await evaluation).toBe("still responsive");
      expect(vi.getTimerCount()).toBe(0);

      captured.resolve({ data: "late-frame" });
      await captured.promise;
      expect(outcome).toBeInstanceOf(ServerBrowserPage.ServerBrowserOperationError);
      expect(send.mock.calls.map(([method]) => method)).toEqual([
        "Page.captureScreenshot",
        "Runtime.evaluate",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser element refs", () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let cdp: CDPSession;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    context = await browser.newContext();
    page = await context.newPage();
    cdp = await context.newCDPSession(page);
  });
  afterEach(async () => {
    await context.close();
  });

  const takeSnapshot = () =>
    ServerBrowserPage.snapshot({
      page,
      cdp,
      renderScale: 1,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });
  const locators = (tree: unknown) => {
    expect(typeof tree).toBe("string");
    return Array.from(
      String(tree).matchAll(/\[ref=([^\]]+)\]/g),
      (match) => `aria-ref=${match[1]}`,
    );
  };
  const buttonLocator = (tree: unknown, name: string) => {
    const line = String(tree)
      .split("\n")
      .find((line) => line.includes(`button "${name}"`));
    const locator = locators(line)[0];
    expect(locator).toBeDefined();
    return locator!;
  };
  const repeatedRows = `<ul>${Array.from({ length: 5 }, (_, i) => `<li>row ${i + 1}<button data-testid="delete-row" onclick="this.parentElement.remove()">delete</button></li>`).join("")}</ul>`;

  it("reads visible names, states and wrapped text without disturbing the agent's references", async () => {
    await page.setContent(`<!doctype html><main role="main">
      <h1>Reading test</h1>
      <p style="width:140px;font:20px monospace"><a href="#next">A link across several lines</a></p>
      <button aria-label="Continue"><svg aria-hidden="true" width="16" height="16"></svg></button>
      <label><input type="checkbox" checked>Subscribe</label>
      <input type="password" value="private password">
      <div aria-hidden="true">inaccessible</div>
      <span style="-webkit-text-security:disc">private pin</span>
      <input value="ordinary text" aria-label="Query">
      <div style="margin-top:1200px">End of page</div>
    </main>`);
    const ref = buttonLocator((await takeSnapshot()).accessibilityTree, "Continue");
    await cdp.send("Accessibility.enable");
    // Two viewers of a desktop tab share its debugger. One finishes while the other is mid-read.
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const shared = {
      send: async (...args: Parameters<CDPSession["send"]>) => {
        if (args[0].startsWith("Accessibility.get")) {
          reached.resolve();
          await resume.promise;
        }
        return cdp.send(...args);
      },
    } as CDPSession;
    const overlapped = readPreviewAccessibility(shared);
    await reached.promise;
    const first = await readPreviewAccessibility(cdp);
    resume.resolve();
    expect(await overlapped).toEqual(first);
    expect(first?.nodes).toContainEqual(
      expect.objectContaining({ role: "heading", level: 1, name: "Reading test" }),
    );
    expect(first?.nodes).toContainEqual(
      expect.objectContaining({ role: "checkbox", checked: "true", name: "Subscribe" }),
    );
    expect(first?.nodes).toContainEqual(
      expect.objectContaining({ role: "button", name: "Continue" }),
    );
    const lines = first?.nodes.find((n) => n.role === "link")?.lines ?? [];
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.map((line) => line[4]).join("")).toBe("A link across several lines");
    expect(lines[1]![1]).toBeGreaterThan(lines[0]![1]);
    expect(JSON.stringify(first)).toContain("ordinary text");
    expect(JSON.stringify(first)).not.toMatch(/private|inaccessible|End of page/);
    await ServerBrowserPage.click(page, { locator: ref, timeoutMs: 1_000 });
    expect(await page.locator("button:focus").count()).toBe(1);
    await page.getByText("End of page").scrollIntoViewIfNeeded();
    const next = await readPreviewAccessibility(cdp);
    expect(JSON.stringify(next)).toContain("End of page");
    expect(JSON.stringify(next)).not.toContain("Reading test");
  });

  it("includes visible frame and slotted content and avoids duplicate or masked names", async () => {
    await page.setContent(`<!doctype html>
      <input type="checkbox" role="button" style="opacity:0;position:fixed;right:0;width:44px;height:44px" aria-label="Main menu">
      <div role="textbox"><span style="-webkit-text-security:disc">private pin</span></div>
      <input id="pin" style="-webkit-text-security:disc" value="private pin">
      <button aria-labelledby="pin">Reveal</button>
      <a href="#pin" aria-labelledby="pin"><h4>Reset</h4></a>
      <button>Copy <span role="img" aria-labelledby="pin">i</span></button>
      <div id="slot-host"><a href="#">Slotted link</a></div>
      <script>document.querySelector("#slot-host").attachShadow({mode:"open"}).innerHTML="<slot></slot>"</script>
      <h2><a href="#heading">Linked title</a></h2>
      <a href="#card"><h3>Card title</h3></a>
      <iframe style="margin-left:80px" srcdoc="<h3>Inside frame</h3><button>Continue</button>"></iframe>
      <div style="max-width:200px;height:30px;overflow:hidden">
        <button><span style="pointer-events:none">Save</span></button>
        <p>Clipped</p>
      </div>`);
    await cdp.send("Accessibility.enable");
    const snapshot = await readPreviewAccessibility(cdp);
    const nodes = snapshot?.nodes ?? [];
    expect(nodes.find((n) => n.name === "Main menu")?.floating).toBe(true);
    const frame = nodes.find((n) => n.name === "Inside frame");
    expect(frame?.role).toBe("heading");
    expect(frame?.lines[0]?.[0]).toBeGreaterThan(80);
    expect(nodes.map((n) => n.name)).toEqual(
      expect.arrayContaining(["Main menu", "Slotted link", "Continue", "Save"]),
    );
    expect(nodes.filter((n) => n.name === "Linked title")).toMatchObject([
      { role: "link", level: 2 },
    ]);
    expect(nodes.filter((n) => n.name === "Card title")).toMatchObject([
      { role: "link", level: 3 },
    ]);
    expect(JSON.stringify(snapshot)).not.toMatch(/private pin|Clipped/);
  });

  it("keeps every visible control and places its text where the page paints it", async () => {
    await page.setContent(`<!doctype html>
      <style>html,body{height:100%;margin:0} body{overflow-x:hidden}</style>
      <pre id="code" style="margin:0;width:200px;overflow:auto;font:20px monospace">${"hidden ".repeat(20)}shown${" after".repeat(20)}</pre>
      <iframe id="scaled" style="border:0;width:300px;height:100px;transform:scale(.5);transform-origin:0 0"
        srcdoc="<style>body{margin:0}</style><button style='position:absolute;left:100px;top:40px;width:80px;height:30px'>Scaled</button>"></iframe>
      <div style="overflow:hidden;height:0"><button style="position:fixed;right:0;bottom:0">Fixed menu</button></div>
      <div style="overflow:hidden;width:50px;height:20px"><button style="position:absolute;left:400px;top:150px">Dropdown</button></div>
      <div style="visibility:hidden">Unseen<button style="visibility:visible">Revealed</button></div>
      <a href="#story" aria-label="Read the full story"><h3>Story</h3></a>
      <button><h4>Accordion</h4></button>
      <button aria-label="Close"><span role="img" aria-label="cross">x</span></button>
      <input id="unnamed">
      <input type="range" aria-label="Volume" min="100" max="200" value="150">
      <div role="slider" aria-label="Zoom" aria-valuenow="30" aria-valuemin="0" aria-valuemax="60">50%</div>
      <input type="number" aria-label="Unbounded" value="5">
      <h2 style="width:320px;font:20px monospace">Start of a long line <a href="#wrapped">wraps here</a></h2>
      <div style="height:1500px"></div><button id="below">Below the fold</button>`);
    await page.evaluate(`{
      const code = document.querySelector("#code");
      const range = document.createRange();
      range.setStart(code.firstChild, code.textContent.indexOf("shown"));
      range.setEnd(code.firstChild, code.textContent.indexOf("shown") + 5);
      code.scrollLeft = range.getBoundingClientRect().left;
    }`);
    await cdp.send("Accessibility.enable");
    const nodes = (await readPreviewAccessibility(cdp))?.nodes ?? [];
    const named = (name: string) => nodes.filter((n) => n.name === name);
    for (const name of ["Fixed menu", "Dropdown", "Revealed", "Accordion", "Close"])
      expect(named(name), name).toMatchObject([{ role: "button" }]);
    expect(named("Read the full story")).toMatchObject([{ role: "link", level: 3 }]);
    expect(named("wraps here")).toMatchObject([{ role: "link" }]);
    expect(nodes.filter((n) => n.role === "textbox")).toMatchObject([
      { lines: [[{}, {}, {}, {}, ""]] },
    ]);
    expect(named("Volume")).toMatchObject([{ role: "slider", value: 150, min: 100, max: 200 }]);
    expect(named("Unbounded")).toMatchObject([{ role: "spinbutton", value: 5 }]);
    expect(named("Unbounded")[0]).not.toHaveProperty("max");
    expect(named("Zoom")).toMatchObject([{ role: "slider", value: 30, min: 0, max: 60 }]);
    expect(JSON.stringify(nodes)).not.toMatch(/Unseen|hidden/);
    // 200px of a 12px-wide font, not the 260 characters on the line.
    const code = nodes.find((n) => n.lines[0]![4].includes("shown"))?.lines[0]![4];
    expect(code).toMatch(/^ ?shown after after\b.{0,3}$/);
    const frame = (await page.locator("#scaled").boundingBox())!;
    const [left, top, width, height] = named("Scaled")[0]!.lines[0]!;
    expect([left, top, width, height]).toEqual([frame.x + 50, frame.y + 20, 40, 15]);
    // A long article above must not use up the reader's budget, nor hide a menu it holds.
    await page.evaluate(`document.querySelector("#below").insertAdjacentHTML("beforebegin",
      '<header style="height:50px">Top<nav style="position:fixed;left:0;top:0"><button>Pinned</button></nav></header>' +
      "<p>One</p>\\n".repeat(42000))`);
    await page.locator("#below").scrollIntoViewIfNeeded();
    const bottom = (await readPreviewAccessibility(cdp))?.nodes.map((n) => n.name);
    expect(bottom).toEqual(expect.arrayContaining(["Pinned", "Below the fold"]));
    // A log file is one long text node. Only the lines in view are measured and sent.
    await page.setContent(
      "<body style='margin:0'><pre style='margin:0;font:20px/30px monospace'></pre>",
    );
    await page.evaluate(`{
      const lines = Array.from({ length: 3000 }, (_, i) => "line " + i);
      document.querySelector("pre").textContent = lines.join("\\n");
      scrollTo(0, 60000);
    }`);
    const log = (await readPreviewAccessibility(cdp))!;
    expect(log.nodes.flatMap((n) => n.lines.map((line) => line[4].trim()))).toEqual(
      Array.from({ length: log.height / 30 }, (_, i) => `line ${2000 + i}`),
    );
  });

  it("updates a name even when no new video frame arrives and disposes the reader", async () => {
    await page.setContent('<button aria-label="First">Icon</button>');
    const initial = Promise.withResolvers<void>();
    const changed = Promise.withResolvers<void>();
    const cleared = vi.fn();
    const updates: unknown[] = [];
    const reader = watchPreviewAccessibility(cdp, (value) => {
      if (value === null) cleared();
      const name = value && value !== "moving" ? value.nodes[0]?.name : undefined;
      updates.push(value === "moving" ? value : name);
      if (name === "First") initial.resolve();
      if (name === "Second") changed.resolve();
    });
    try {
      reader.setBlocked(true);
      reader.frame();
      reader.setBlocked(false);
      await initial.promise;
      // A docs site rewrites its hash while the reader scrolls. That is still the same page.
      await page.evaluate("history.replaceState(null, '', '#section')");
      await page.locator("button").evaluate((el) => el.setAttribute("aria-label", "Second"));
      await changed.promise;
      expect(cleared).not.toHaveBeenCalled();
      // Two rows that look the same: scrolling between them paints nothing new.
      await page.setContent(`<div id="list" style="height:80px;overflow:auto;scrollbar-width:none">
        <button aria-label="Open" style="display:block;height:80px">…</button>
        <button aria-label="Remove" style="display:block;height:80px">…</button></div>`);
      await vi.waitFor(() => expect(updates.at(-1)).toBe("Open"));
      await page.evaluate("document.querySelector('#list').scrollTop = 80");
      await vi.waitFor(() => expect(updates.at(-1)).toBe("Remove"));
      expect(updates.slice(-3)).toEqual(["Open", "moving", "Remove"]);
    } finally {
      reader.stop();
    }
  });

  it("clicks the fifth repeated delete control without touching row one", async () => {
    await page.setContent(repeatedRows);
    const result = await takeSnapshot();
    const buttons = String(result.accessibilityTree)
      .split("\n")
      .filter((line) => line.includes('button "delete"'));
    expect(buttons).toHaveLength(5);
    await ServerBrowserPage.click(page, { locator: locators(buttons[4])[0]!, timeoutMs: 1_000 });
    expect(await page.locator("li").allTextContents()).toEqual([
      "row 1delete",
      "row 2delete",
      "row 3delete",
      "row 4delete",
    ]);
  });

  it("captures only pixels without revoking the refs the agent holds", async () => {
    await page.setContent("<button onclick=\"this.textContent='clicked'\">original</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "original");
    const ariaSnapshot = vi.spyOn(page, "ariaSnapshot");
    const pixels = await ServerBrowserPage.snapshotPixels({
      page,
      cdp,
      renderScale: 1,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });
    expect(pixels).toEqual({
      url: "about:blank",
      screenshot: { mimeType: "image/png", data: expect.any(String), width: 1280, height: 720 },
    });
    expect(ariaSnapshot).not.toHaveBeenCalled();
    await ServerBrowserPage.click(page, { locator, timeoutMs: 1_000 });
    expect(await page.locator("button").textContent()).toBe("clicked");
  });

  it("returns from a click once it opens a dialog", async () => {
    await page.setContent(
      `<button onclick="document.body.dataset.answer = String(confirm('sure?'))">Confirm</button>`,
    );
    const dialog = new Promise<import("playwright-core").Dialog>((resolve) =>
      page.once("dialog", resolve),
    );
    await ServerBrowserPage.click(page, {
      locator: buttonLocator((await takeSnapshot()).accessibilityTree, "Confirm"),
      timeoutMs: 1_000,
    });
    await (await dialog).accept();
    await expect.poll(() => page.locator("body").getAttribute("data-answer")).toBe("true");
  });

  it("returns from a key press once it opens a dialog and releases its modifiers before the next key", async () => {
    await page.setContent(`
      <input>
      <script>
        const keys = [];
        document.querySelector("input").addEventListener("keydown", (event) => {
          keys.push([event.key, event.ctrlKey]);
          if (event.key === "Enter") confirm("sure?");
        });
      </script>
    `);
    await page.locator("input").focus();
    const dialog = new Promise<import("playwright-core").Dialog>((resolve) =>
      page.once("dialog", resolve),
    );
    await ServerBrowserPage.press(page, { modifiers: ["Control"], key: "Enter" }, 1_000);
    await (await dialog).accept();
    await ServerBrowserPage.press(page, { key: "a" }, 1_000);
    expect(await page.evaluate("keys")).toEqual([
      ["Control", true],
      ["Enter", true],
      ["a", false],
    ]);
  });

  it("rejects ambiguous CSS controls without clicking any row", async () => {
    await page.setContent(repeatedRows);
    await expect(
      ServerBrowserPage.click(page, {
        selector: 'button[data-testid="delete-row"]',
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/strict mode violation/);
    expect(await page.locator("li").count()).toBe(5);
  });

  it("does not retarget a removed ref to a replacement node", async () => {
    await page.setContent("<button onclick=\"this.textContent='clicked'\">original</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "original");
    await page.setContent("<button onclick=\"this.textContent='clicked'\">replacement</button>");
    await expect(ServerBrowserPage.click(page, { locator, timeoutMs: 100 })).rejects.toThrow();
    expect(await page.locator("button").textContent()).toBe("replacement");
  });

  it("targets iframe input refs and preserves the parent form", async () => {
    await page.setContent(
      '<input aria-label="parent"><iframe srcdoc="<input aria-label=child>"></iframe>',
    );
    await page.frameLocator("iframe").getByRole("textbox").waitFor();
    const result = await takeSnapshot();
    const line = String(result.accessibilityTree)
      .split("\n")
      .find((line) => line.includes('textbox "child"'));
    const locator = locators(line)[0]!;
    await ServerBrowserPage.type(page, { locator, text: "inside iframe", clear: true });
    expect(await page.frameLocator("iframe").getByRole("textbox").inputValue()).toBe(
      "inside iframe",
    );
    expect(await page.getByRole("textbox", { name: "parent" }).inputValue()).toBe("");

    // Non-US characters use insertText, so there is no keyup to wait for after input.
    await page
      .frameLocator("iframe")
      .getByRole("textbox")
      .evaluate((field) =>
        field.setAttribute("oninput", "parent.document.querySelector('input').focus()"),
      );
    await expect(ServerBrowserPage.type(page, { locator, text: "📖draft" })).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
    });
    expect(await page.frameLocator("iframe").getByRole("textbox").inputValue()).toBe(
      "inside iframe📖",
    );
    expect(await page.getByRole("textbox", { name: "parent" }).inputValue()).toBe("");
  });

  it("reports iframe element boxes where a click by coordinates reaches them", async () => {
    await page.setContent(
      `<body style="margin:0"><header style="height:48px"></header>
      <iframe style="border:0" srcdoc="<body style='margin:0'><button onclick='top.hit=1'>Save</button>"></iframe>`,
    );
    await page.frameLocator("iframe").getByRole("button").waitFor();
    const { accessibilityTree } = await takeSnapshot();
    const box = /button "Save".*\[box=([^\]]+)\]/.exec(String(accessibilityTree))?.[1];
    const [x, y, width, height] = box!.split(",").map(Number) as [number, number, number, number];
    await ServerBrowserPage.click(page, { x: x + width / 2, y: y + height / 2 });
    expect(await page.evaluate("window.hit")).toBe(1);
  });

  it("types into a cross-site iframe editor after a click and through its paragraph, not after it loses focus", async () => {
    await page.route("http://widget.example/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<div role=textbox aria-label=Ask contenteditable><p><br></p></div><output></output>
          <script>document.querySelector("div").onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();document.querySelector("output").textContent=e.target.innerText.trim()}}</script>`,
      }),
    );
    await page.route("http://parent.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<iframe src="http://widget.example/"></iframe>',
      }),
    );
    await page.goto("http://parent.test/");
    const widget = page.frameLocator("iframe");
    await widget.getByRole("textbox").waitFor();
    const tree = String((await takeSnapshot()).accessibilityTree).split("\n");
    const paragraph = locators(tree.find((line) => line.includes("paragraph")))[0]!;

    await widget.locator("p").click();
    await ServerBrowserPage.type(page, { text: "hello" });
    await ServerBrowserPage.type(page, { locator: paragraph, text: " world" });
    await ServerBrowserPage.press(page, { key: "Enter" });
    expect(await widget.locator("output").textContent()).toBe("hello world");

    // Once the frame loses focus, typing without a target must not reach back into it.
    await page.locator("iframe").blur();
    await expect(ServerBrowserPage.type(page, { text: "!" })).rejects.toThrow(
      "not an enabled text field",
    );
  });

  it("types into a field that builds its value from keydown, with and without clear", async () => {
    await page.setContent(
      `<input id=a><input id=b><script>for(const f of[a,b]){f.keys="";f.onkeydown=e=>{if(e.key.length===1){e.preventDefault();f.keys+=e.key}}}</script>`,
    );
    const keys = (selector: string) =>
      page.locator(selector).evaluate((field) => (field as unknown as { keys: string }).keys);
    await ServerBrowserPage.type(page, { locator: "#a", text: "girona42" });
    expect(await keys("#a")).toBe("girona42");
    await ServerBrowserPage.type(page, { locator: "#b", text: "girona42", clear: true });
    expect(await keys("#b")).toBe("girona42");
    await ServerBrowserPage.type(page, { locator: "#b", text: "a".repeat(501), clear: true });
    expect(await keys("#b")).toBe(`girona42${"a".repeat(501)}`);

    await page.setContent(
      `<form onsubmit="event.preventDefault();sent.value='sent'"><label for=e>Email</label><input id=e value=old><input id=d type=date value=2020-02-02><label>Tint <input id=c type=color></label><input id=r type=range><textarea id=t></textarea><input id=sent></form>`,
    );
    await ServerBrowserPage.type(page, { locator: "text=Email", text: "a@b.c", clear: true });
    expect(await page.locator("#e").inputValue()).toBe("a@b.c");
    await ServerBrowserPage.type(page, { locator: "#d", text: "2026-01-31", clear: true });
    expect(await page.locator("#d").inputValue()).toBe("2026-01-31");
    await ServerBrowserPage.type(page, { locator: "text=Tint", text: "#ff0000", clear: true });
    expect(await page.locator("#c").inputValue()).toBe("#ff0000");
    await ServerBrowserPage.type(page, { locator: "#r", text: "70", clear: true });
    expect(await page.locator("#r").inputValue()).toBe("70");
    await ServerBrowserPage.type(page, { locator: "#e", text: "x\ny" });
    await ServerBrowserPage.type(page, { locator: "#t", text: "one\r\ntwo" });
    expect(await page.locator("#t").inputValue()).toBe("one\ntwo");
    expect(await page.locator("#sent").inputValue()).toBe("");
  });

  it("clears just the targeted paragraph while the editor holds focus", async () => {
    await page.setContent("<div contenteditable><p id=p>old</p><p>keep</p><input value=old></div>");
    await ServerBrowserPage.type(page, { locator: "#p", clear: true, text: "new" });
    expect(await page.locator("p").allTextContents()).toEqual(["new", "keep"]);
    await ServerBrowserPage.type(page, { locator: "input", clear: true, text: "inside" });
    expect(await page.locator("input").inputValue()).toBe("inside");
  });

  it.each([
    { caret: "in another paragraph", focusFirst: true },
    { caret: "outside the editor", focusFirst: false },
  ])("types into the targeted paragraph when the caret starts $caret", async ({ focusFirst }) => {
    await page.setContent("<div contenteditable><p id=a>first</p><p id=b>second</p></div>");
    if (focusFirst) await page.locator("#a").click();
    await ServerBrowserPage.type(page, { locator: "#b", text: "X" });
    expect(await page.locator("p").allTextContents()).toEqual(["first", "secondX"]);
  });

  it("stops typing when clearing the target or typing a character moves focus", async () => {
    await page.setContent(
      `<label for=a>Title</label><input id=a value=old oninput="b.focus()"><input id=b value=keep onkeydown="this.value+=event.key">`,
    );
    await expect(
      ServerBrowserPage.type(page, { locator: "text=Title", clear: true, text: "draft" }),
    ).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
      message: expect.stringContaining("0 of 5"),
    });
    expect(await page.locator("#b").inputValue()).toBe("keep");

    expect(await page.locator("#a").inputValue()).toBe("");
    await page.locator("#a").focus();
    // Only the first key re-checks focus; later keys learn of the blur asynchronously, so a slow
    // runner can count blocked keys as sent. The field values show what really landed.
    await expect(ServerBrowserPage.type(page, { text: "draft" })).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
      message: expect.stringMatching(/Sent [1-5] of 5/),
    });
    expect(await page.locator("#a").inputValue()).toBe("d");
    expect(await page.locator("#b").inputValue()).toBe("keep");

    // Focus can move during the last keydown, before the browser inserts the character.
    await page.setContent(`<input id=a onkeydown="b.focus()"><input id=b value=keep>`);
    await expect(ServerBrowserPage.type(page, { locator: "#a", text: "x" })).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
    });
    expect(await page.locator("#b").inputValue()).toBe("keep");
    await ServerBrowserPage.type(page, { text: "!" });
    expect(await page.locator("#b").inputValue()).toContain("!");

    // The last keydown can also remove the field, so its character never arrives.
    await page.setContent(
      `<input id=a onkeydown="this.remove()"><script>keys="";onkeypress=e=>keys+=e.key</script>`,
    );
    await expect(ServerBrowserPage.type(page, { locator: "#a", text: "x" })).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
    });
    expect(await page.evaluate("keys")).toBe("");
    await page.setContent(`<input id=a oninput="if(this.value==='xy')this.remove()">`);
    await ServerBrowserPage.type(page, { locator: "#a", text: "xy" });
  });

  it("shows dotted fields as dots wherever their value appears, keeping text values and refs", async () => {
    await page.setContent(`
      <table><tr><td>password:</td><td><input id="pw" type="password" aria-label="Password"></td></tr></table>
      <input aria-label="Username" value="maria">
      <input type="password" aria-label='saved" [ref=e2]: x' placeholder="hint" value="saved-pass">
      <input type="password" role="combobox" aria-label="Code" value="role-pass">
      <input aria-label="PIN" style="-webkit-text-security: disc" value="styled-pass">
      <div contenteditable style="-webkit-text-security: disc">editable-pass</div>
      <iframe srcdoc="<input type=password aria-label=child value=frame-pass>"></iframe>
      <iframe id="blank" src="javascript:false"></iframe>
      <p>Order styled-pass-2</p>
      <script>
        // A frame that never commits a document, filled by its parent.
        blank.contentDocument.body.innerHTML = "<input type=password aria-label=blank value=blank-pass>";
        // Page script can't change the value the snapshot sees.
        Object.defineProperty(HTMLInputElement.prototype, "value", { get: () => "" });
      </script>`);
    await page.frameLocator("iframe[srcdoc]").getByRole("textbox").waitFor();
    await ServerBrowserPage.type(page, { locator: "#pw", text: "typed-pass" });
    const result = await takeSnapshot();
    const tree = String(result.accessibilityTree);
    expect(tree).toContain('textbox "blank"');
    expect(tree).not.toMatch(
      /typed-pass|saved-pass|role-pass|styled-pass|editable-pass|frame-pass|blank-pass/,
    );
    expect(result.visibleText).not.toContain("editable-pass");
    expect(result.visibleText).toContain("Order ••••••••-2");
    expect(tree).toMatch(/textbox "Username" [^\n]*: maria$/m);
    const line = tree.split("\n").find((line) => line.includes('textbox "Password"'));
    expect(line).toMatch(/: •+$/);
    await ServerBrowserPage.type(page, { locator: locators(line)[0]!, text: "next", clear: true });
    expect(await page.locator("#pw").inputValue()).toBe("next");
  });

  it("shows a data: link or blocked data: navigation by media type only", async () => {
    // Chromium keeps raw spaces and quotes in both, so a payload can't be cut at either.
    await page.setContent(`
      <a download href="data:text/plain;charset=&quot;a,b&quot;,head PAYLOAD'tail">Key</a>
      <a href="https://example.com/data:report,2026">Report</a>
      <a href="#">data:text/plain,label</a>
      <a href='"data:text/plain,relative'>Relative</a>
      <a href=" data:text/plain,PAYLOAD">Spaced</a>
      <a href="da&#9;ta:text/plain,PAYLOAD">Tabbed</a>
      <a href="data:text/plain,head&#x2028;PAYLOAD">Separated</a>
      <a href="data:PAYLOAD,x">Typeless</a>
      <a href="&#11;data:text/plain,PAYLOAD">Vertical tab</a>
      <a href="&#8;data:text/plain,PAYLOAD">Backspace</a>
      <a id="controlled">Controlled</a>
      <a id="escaped">Escaped</a>
      <script>
        controlled.href = "\\x01data:text/plain,PAYLOAD";
        escaped.href = "\\x02da\\tta:text/plain,PAYLOAD";
      </script>`);
    const tree = String((await takeSnapshot()).accessibilityTree);
    expect(tree.match(/\/url: data:text\/plain,…$/gm)).toHaveLength(8);
    expect(tree).toContain("/url: data:,…");
    expect(tree).toContain("/url: https://example.com/data:report,2026");
    expect(tree).toMatch(/link "data:text\/plain,label" \[ref=t3-/);
    expect(tree).not.toMatch(/PAYLOAD|tail|charset|\u2028/);
    expect(tree).toContain('/url: "\\"data:text/plain,relative"');
  });

  it("revokes refs after navigation even when labels are identical", async () => {
    await page.goto("data:text/html,<button>continue</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "continue");
    await page.goto("data:text/html,<button>continue</button><p>new document</p>");
    await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
  });

  it("does not allow native refs to bypass generation validation", async () => {
    await page.setContent("<button>continue</button>");
    await takeSnapshot();
    await expect(ServerBrowserPage.click(page, { locator: "aria-ref=e1" })).rejects.toThrow(
      /stale/,
    );
  });

  it.each([
    ['<option value="eu">Paris</option><option value="eu"> Berlin </option>', "Berlin"],
    [
      '<option value="a" label="Room 1">A</option><option value="b" label="Room  1">B</option>',
      "Room  1",
    ],
  ])("selects the named option, not an earlier look-alike (%s)", async (options, name) => {
    await page.setContent(`<select>${options}</select>`);
    await ServerBrowserPage.select(page, { selector: "select", values: [name] });
    expect(await page.evaluate("document.querySelector('select').selectedIndex")).toBe(1);
  });

  it("keeps a resolved option exact while waiting for another that loads later", async () => {
    // The option list adds "late" only once it has been read, so the lookup always misses it.
    await page.setContent(`
      <select multiple><option value="a" label="Room 1">A</option><option value="b" label="Room  1">B</option></select>
      <script>
        const select = document.querySelector("select");
        const options = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "options").get;
        Object.defineProperty(select, "options", {
          get() {
            setTimeout(() => options.call(select).length === 2 && select.append(new Option("Later", "late")));
            return options.call(this);
          },
        });
      </script>`);
    await expect(
      ServerBrowserPage.select(page, { selector: "select", values: ["Room  1", "late"] }),
    ).resolves.toEqual({ selected: ["b", "late"] });
  });

  it("waits for text shown inside an iframe", async () => {
    await page.setContent('<iframe srcdoc="<p>Hello</p>"></iframe>');
    await page.frameLocator("iframe").getByText("Hello").waitFor();
    await ServerBrowserPage.waitFor(page, { text: "Hello", timeoutMs: 1_000 });
  });

  it("evaluates top-level await and returns the last expression's value", async () => {
    await page.setContent("<title>Ready</title>");
    const result = await ServerBrowserPage.evaluate(
      page,
      cdp,
      { expression: "await Promise.resolve(); document.title" },
      5_000,
    );
    expect(result).toBe("Ready");
  });

  it("still awaits the promise an async function returns", async () => {
    const result = await ServerBrowserPage.evaluate(
      page,
      cdp,
      { expression: "(async () => { await 0; return 1 })()" },
      5_000,
    );
    expect(result).toBe(1);
  });

  it("does not rerun an expression whose awaited browser call rejects with a SyntaxError", async () => {
    let posts = 0;
    await page.route("http://preview.test/**", (route) => {
      if (route.request().method() === "POST") posts++;
      return route.fulfill({ contentType: "text/html", body: "<title>Ready</title>" });
    });
    await page.goto("http://preview.test/");
    const evaluation = ServerBrowserPage.evaluate(
      page,
      cdp,
      {
        expression:
          "(async () => { const r = await fetch('/api', { method: 'POST' }); return r.json() })()",
      },
      5_000,
    );
    await expect(evaluation).rejects.toThrow("is not valid JSON");
    expect(posts).toBe(1);
  });
});

describe("server browser snapshot screenshot", () => {
  let browser: Browser;
  let context: BrowserContext;

  beforeAll(async () => {
    // ServerBrowserContexts launches with these, and the capture scale depends on them.
    browser = await chromium.launch({
      headless: true,
      args: ["--disable-gpu", "--force-device-scale-factor=2"],
    });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
  });
  afterEach(async () => {
    await context.close();
  });

  // Blue on the left half and red on the right, so a mirrored left half shows up on the right.
  const halves = (overlay: string) => `
    <style>
      body { margin: 0; background: white; }
      .half { position: absolute; top: 0; width: 640px; height: 800px; }
      .overlay { position: fixed; inset: 0; ${overlay} }
    </style>
    <div class="half" style="left: 0; background: #2563eb"></div>
    <div class="half" style="left: 640px; background: #ef4444"></div>
    <div class="overlay"></div>`;

  const screenshotOf = async (html: string) => {
    const page = await context.newPage();
    await page.setContent(html);
    const input = {
      page,
      cdp: await context.newCDPSession(page),
      renderScale: 2,
      fullScreenshot: true,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    };
    const { screenshot, fullScreenshot } = await ServerBrowserPage.snapshot(input);
    // The server has no DOM types, so the decoder runs as page source.
    const points = [
      [0.15, 0.75],
      [0.85, 0.25],
      [0.85, 0.75],
    ];
    const pixels = (await page.evaluate(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(screenshot.data)}), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      return ${JSON.stringify(points)}.map(([x, y]) =>
        Array.from(context.getImageData(x * bitmap.width, y * bitmap.height, 1, 1).data),
      );
    })()`)) as Array<[number, number, number, number]>;
    return { screenshot, fullScreenshot, pixels, input };
  };
  const colorOf = ([red, green, blue]: readonly [number, number, number, number]) =>
    blue - red > 100 ? "blue" : red - blue > 100 ? "red" : `rgb(${red}, ${green}, ${blue})`;

  it("captures a blurred backdrop-filter page as rendered, not mirrored", async () => {
    const { screenshot, pixels } = await screenshotOf(halves("backdrop-filter: blur(4px);"));

    expect({
      size: [screenshot.width, screenshot.height],
      colors: pixels.map(colorOf),
    }).toEqual({ size: [1280, 800], colors: ["blue", "red", "red"] });
  });

  it("captures a plain page at the shrunk size with its content in place", async () => {
    const { screenshot, fullScreenshot, pixels, input } = await screenshotOf(halves(""));
    const metadata = await ServerBrowserPage.snapshotMetadata(input);

    expect({
      size: [screenshot.width, screenshot.height],
      fullSize: [fullScreenshot?.width, fullScreenshot?.height],
      metadataSize: metadata.screenshot,
      colors: pixels.map(colorOf),
    }).toEqual({
      size: [1280, 800],
      fullSize: [2560, 1600],
      metadataSize: { width: 1280, height: 800 },
      colors: ["blue", "red", "red"],
    });
  });
});

describe("server browser drag", () => {
  it("fails the drag, not the server, when it times out while the cursor is still moving", async () => {
    const timedOut = new Error("locator.dragTo: Timeout 30000ms exceeded.");
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const targetBox = Promise.withResolvers<typeof box>();
    const page = {
      locator: (selector: string) =>
        selector === "#card"
          ? {
              scrollIntoViewIfNeeded: async () => {},
              boundingBox: async () => box,
              dragTo: () => Promise.reject(timedOut),
            }
          : { boundingBox: () => targetBox.promise },
    } as unknown as Page;
    const unobserved: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => unobserved.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let finished = false;
      const settled = ServerBrowserPage.drag(page, { source: "#card", target: "#lane" }).then(
        () => null,
        (error: unknown) => error,
      );
      void settled.then(() => (finished = true));
      // Two macrotask turns: Node reports a rejection nobody observed after the first.
      for (let turn = 0; turn < 2; turn++) {
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Node emits unhandledRejection only between macrotasks; no promise can mark that point.
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(finished).toBe(false);
      targetBox.resolve(box);

      expect(await settled).toBe(timedOut);
      expect(unobserved).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("server browser click", () => {
  it("clicks a target the page replaced while it was being scrolled into view", async () => {
    let scrolls = 0;
    const clicks: Array<unknown> = [];
    const page = {
      locator: () => ({
        // Playwright resolves the node once; a page re-rendering it detaches that node.
        scrollIntoViewIfNeeded: async () => {
          if (scrolls++ === 0) {
            throw new Error("locator.scrollIntoViewIfNeeded: Element is not attached to the DOM");
          }
        },
        boundingBox: async () => ({ x: 0, y: 0, width: 20, height: 20 }),
        click: async (options: unknown) => {
          clicks.push(options);
        },
        count: async () => 1,
      }),
      once: () => {},
      off: () => {},
    } as unknown as Page;

    await expect(ServerBrowserPage.click(page, { selector: "#save" })).resolves.toEqual({
      x: 10,
      y: 10,
    });
    expect(clicks).toHaveLength(1);
  });
});

describe("recording encoder cursor", () => {
  it("glides the agent cursor to its target and rings the click on arrival", async () => {
    let now = 0;
    const drawn: Array<{
      readonly at: number;
      readonly kind: "cursor" | "ring";
      readonly x: number;
    }> = [];
    const context = {
      drawImage: () => {},
      fillRect: () => {},
      save: () => {},
      restore: () => {},
      scale: () => {},
      fill: () => {},
      stroke: () => {},
      beginPath: () => {},
      translate: (x: number) => drawn.push({ at: now, kind: "cursor", x: x + 2 }),
      arc: (x: number) => drawn.push({ at: now, kind: "ring", x }),
    };
    class FakeRecorder {
      static isTypeSupported = () => true;
      stream = { getTracks: () => [] };
      onstart = () => {};
      start() {
        this.onstart();
      }
    }
    const sandbox = NodeVM.createContext({
      Uint8Array,
      Blob,
      Promise,
      Math,
      Path2D: function Path2D() {},
      MediaRecorder: FakeRecorder,
      performance: { now: () => now },
      setInterval: () => 0,
      clearInterval: () => {},
      createImageBitmap: async () => ({ width: 100, height: 100, close: () => {} }),
      document: {
        createElement: () => ({ getContext: () => context, captureStream: () => ({}) }),
      },
      window: {} as {
        __t3Recorder?: {
          frame(data: string, width: number): Promise<boolean>;
          cursor(x: number, y: number, click: boolean): void;
        };
      },
    });
    NodeVM.runInContext(ServerBrowserPage.recordingEncoderScript(30), sandbox);
    const recorder = sandbox.window.__t3Recorder!;
    await recorder.frame("", 100);
    recorder.cursor(0, 0, false);
    now = 1000;
    recorder.cursor(80, 0, false);
    const glide = ServerBrowserPage.RECORDING_CURSOR_GLIDE_MS;
    const at = (time: number, kind: "cursor" | "ring") =>
      drawn.findLast((entry) => entry.at === time && entry.kind === kind)?.x;

    now = 1000 + glide / 2;
    recorder.cursor(80, 0, true);
    expect(at(now, "cursor")).toBeCloseTo(70);
    expect(at(now, "ring")).toBeUndefined();

    now = 1000 + glide + 100;
    recorder.cursor(80, 0, false);
    expect(at(now, "cursor")).toBe(80);
    expect(at(now, "ring")).toBe(80);
  });
});

it("earlier requests leave out recorded ones and name each failure", async () => {
  const server = NodeHttp.createServer((request, response) => {
    const send = () => {
      response.statusCode = request.url === "/bad.js" ? 404 : 200;
      response.end();
    };
    if (request.url === "/slow") slow.resolve(send);
    else send();
  });
  const slow = Promise.withResolvers<() => void>();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true });
  try {
    const { port } = server.address() as NodeNet.AddressInfo;
    const [origin, other] = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
    const page = await browser.newPage();
    await page.goto(`${origin}/`);
    await page.evaluate(`Promise.all([
      ...["/twice", "${other}/blocked"].map((url) => fetch(url).catch(() => {})),
      new Promise((resolve) => {
        const script = document.createElement("script");
        script.src = "${other}/bad.js";
        script.onerror = resolve;
        document.head.append(script);
      }),
    ]).then(() => fetch("/twice")).then(() => void fetch("/slow"))`);
    const timed = (count: number) =>
      page.evaluate(`new Promise((resolve) => {
        new PerformanceObserver((_, observer) => {
          if (performance.getEntriesByType("resource").length < ${count}) return;
          observer.disconnect();
          resolve();
        }).observe({ type: "resource", buffered: true });
      })`);
    const recorded = { url: `${origin}/twice`, method: "GET", status: 200, failed: false };
    const read = async () =>
      (await ServerBrowserPage.earlierRequests(page, [{ ...recorded, timestamp: "" }]))?.map(
        (entry) => [entry.url, entry.status, entry.errorText],
      );
    const ended = [
      [`${origin}/`, 200, undefined],
      [`${origin}/twice`, 200, undefined],
      [`${other}/blocked`, null, "net::ERR_FAILED"],
      [`${other}/bad.js`, 404, undefined],
    ];
    await timed(4);
    const first = await read();
    expect(first).toHaveLength(ended.length);
    expect(first).toEqual(expect.arrayContaining(ended));
    const slowTimed = timed(5);
    (await slow.promise)();
    await slowTimed;
    expect(await read()).toContainEqual([`${origin}/slow`, 200, undefined]);
  } finally {
    await browser.close();
    server.close();
  }
});
