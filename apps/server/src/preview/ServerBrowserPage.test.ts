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
        zoomFactor: 1,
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
      zoomFactor: 1,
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

  it("fills a large page's tree with the same lines a full read has", async () => {
    const secret = "s3cret".repeat(40);
    const rows = Array.from({ length: 1_500 }, (_, i) => `<li><button>Row ${i}</button></li>`);
    const nativeRefs = (tree: unknown) => String(tree).replace(/\[ref=t3-\S+-(\w+)\]/g, "[ref=$1]");
    await page.setContent(`<ul>${rows.join("")}</ul>`);
    const full = await page.ariaSnapshot({ mode: "ai", boxes: true });
    expect(full.length).toBeGreaterThan(100_000);
    expect(nativeRefs((await takeSnapshot()).accessibilityTree)).toBe(full.slice(0, 20_000));

    // Hiding the password shortens the first read below the limit, so the rest is read too.
    const leaks = `<p>${secret}</p>`.repeat(300);
    await page.setContent(
      `<input type="password" value="${secret}">${leaks}<ul>${rows.join("")}</ul>`,
    );
    const masked = nativeRefs((await takeSnapshot()).accessibilityTree);
    expect(masked).toHaveLength(20_000);
    expect(masked).toContain('button "Row 1"');
    expect(masked).not.toContain("s3cret");
  });

  it("captures only pixels without revoking the refs the agent holds", async () => {
    await page.route("http://pixels.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: route.request().url().endsWith("/next")
          ? "<p>next</p>"
          : "<button onclick=\"this.textContent='clicked'\">original</button>",
      }),
    );
    await page.goto("http://pixels.test/start");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "original");
    const ariaSnapshot = vi.spyOn(page, "ariaSnapshot");
    const takePixels = () =>
      ServerBrowserPage.snapshotPixels({
        page,
        cdp,
        renderScale: 1,
        zoomFactor: 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      });
    const send = cdp.send.bind(cdp);
    const cdpSpy = vi.spyOn(cdp, "send").mockImplementation(async (method, params) => {
      if (method === "Page.captureScreenshot") {
        await page.evaluate("history.replaceState(null, '', '/pushed')");
      }
      return send(method, params);
    });
    const pixels = await takePixels();
    expect(pixels).toEqual({
      url: "http://pixels.test/pushed",
      screenshot: { mimeType: "image/png", data: expect.any(String), width: 1280, height: 720 },
    });
    expect(ariaSnapshot).not.toHaveBeenCalled();
    await ServerBrowserPage.click(page, { locator, timeoutMs: 1_000 });
    expect(await page.locator("button").textContent()).toBe("clicked");

    let shots = 0;
    cdpSpy.mockImplementation(async (method, params) => {
      if (method === "Page.captureScreenshot" && shots++ === 0) {
        await page.goto("http://pixels.test/next");
      }
      return send(method, params);
    });
    const navigated = await takePixels();
    expect(shots).toBe(2);
    expect(navigated.url).toBe("http://pixels.test/next");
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

  it("keeps refs through history updates and iframe churn, revoking only a replaced iframe's", async () => {
    await page.setContent(`
      <button onclick="this.dataset.hit = 'yes'">outer</button>
      <iframe id="child" srcdoc="<button>inner</button>"></iframe>
      <iframe id="ad" style="display:none" srcdoc="ad"></iframe>`);
    await page.frameLocator("#child").getByRole("button").waitFor();
    const ariaSnapshot = page.ariaSnapshot.bind(page);
    const spy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await page.evaluate("history.replaceState(null, '', '#during')");
      return ariaSnapshot(options);
    });
    const { accessibilityTree } = await takeSnapshot();
    expect(spy).toHaveBeenCalledTimes(1);

    await page.evaluate(
      "history.pushState(null, '', '#after'); document.querySelector('#ad').remove()",
    );
    await ServerBrowserPage.click(page, { locator: buttonLocator(accessibilityTree, "inner") });
    await page.evaluate("document.querySelector('#child').srcdoc = '<button>inner</button><p>new'");
    await page.frameLocator("#child").getByText("new").waitFor();
    await expect(
      ServerBrowserPage.click(page, { locator: buttonLocator(accessibilityTree, "inner") }),
    ).rejects.toThrow(/stale/);
    await ServerBrowserPage.click(page, { locator: buttonLocator(accessibilityTree, "outer") });
    expect(await page.getByRole("button", { name: "outer" }).getAttribute("data-hit")).toBe("yes");
  });

  it("captures while hidden iframes are replaced and a visible one updates its history", async () => {
    await page.route("http://parent.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: route.request().url().endsWith("/child")
          ? "<button>inner</button>"
          : `<p>first-pass second-pass</p><iframe src="/child"></iframe>
            <iframe class="ad" style="display:none" srcdoc="<input type=password value=first-pass>"></iframe>`,
      }),
    );
    await page.goto("http://parent.test/");
    await takeSnapshot();
    const child = page.frames().find((frame) => frame.url().endsWith("/child"))!;
    const ariaSnapshot = page.ariaSnapshot.bind(page);
    vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await child.evaluate("history.pushState(null, '', '#' + Math.random())");
      await page.evaluate(`document.querySelector(".ad").remove();
        document.body.insertAdjacentHTML("beforeend", '<iframe class="ad" style="display:none" srcdoc="<input type=password value=second-pass>"></iframe>')`);
      await page.frameLocator(".ad").locator("input").waitFor({ state: "attached" });
      return ariaSnapshot(options);
    });
    const { accessibilityTree, visibleText } = await takeSnapshot();
    expect(accessibilityTree).toContain('button "inner"');
    expect(visibleText).toContain("•••••••• ••••••••");
    expect(accessibilityTree).not.toMatch(/first-pass|second-pass/);
  });

  it("drops text a hidden iframe's password was copied to when both are gone before it is read", async () => {
    await page.setContent(
      `<p></p><button>Go</button><iframe style="display:none" srcdoc="<input type=password>"></iframe>`,
    );
    await page.frameLocator("iframe").locator("input").waitFor({ state: "attached" });
    const ariaSnapshot = page.ariaSnapshot.bind(page);
    vi.spyOn(page, "ariaSnapshot").mockImplementationOnce(async (options) => {
      await page.evaluate(`document.querySelector("iframe").contentDocument.querySelector("input").value =
        document.querySelector("p").textContent = "brief-pass"`);
      const tree = await ariaSnapshot(options);
      expect(tree).toContain("brief-pass");
      await page.evaluate(`document.querySelector("p").textContent = "";
        document.querySelector("iframe").remove()`);
      return tree;
    });
    const { accessibilityTree, visibleText } = await takeSnapshot();
    expect(accessibilityTree).toContain('button "Go"');
    expect(`${accessibilityTree}${visibleText}`).not.toContain("brief-pass");
  });

  it("rejects a visible iframe whose masking read fails even when a sibling navigates", async () => {
    await page.route("http://masking.test/**", (route) => {
      const { pathname } = new URL(route.request().url());
      const body =
        pathname === "/visible"
          ? '<input type="password" aria-label="secret" value="child-secret">'
          : pathname === "/sibling"
            ? "<p>sibling</p>"
            : `<p>Echo child-secret</p>
              <iframe src="/visible"></iframe>
              <iframe id="sibling" style="display:none" src="/sibling"></iframe>`;
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto("http://masking.test/");
    await page.frameLocator('iframe[src="/visible"]').getByRole("textbox").waitFor();
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const visibleFrameId = frameTree.childFrames?.find((child) =>
      child.frame.url.endsWith("/visible"),
    )?.frame.id;
    expect(visibleFrameId).toBeDefined();
    const send = cdp.send.bind(cdp);
    vi.spyOn(cdp, "send").mockImplementation(async (method, params) => {
      if (
        method === "Page.createIsolatedWorld" &&
        (params as { readonly frameId?: string } | undefined)?.frameId === visibleFrameId
      ) {
        throw new Error("Simulated isolated-world failure");
      }
      return send(method, params);
    });
    const sibling = page.frames().find((frame) => frame.url().endsWith("/sibling"))!;
    const ariaSnapshot = page.ariaSnapshot.bind(page);
    vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await sibling.evaluate("history.pushState(null, '', '#' + Math.random())");
      return ariaSnapshot(options);
    });
    await expect(takeSnapshot()).rejects.toThrow("couldn't be checked for hidden values");
  });

  it("rejects a hidden cross-process iframe whose CDP session is refused", async () => {
    await page.route("http://*.test/**", (route) => {
      const { hostname } = new URL(route.request().url());
      const body =
        hostname === "parent.test"
          ? `<p>Echo oopif-secret</p><iframe style="display:none" src="http://child.test/"></iframe>`
          : '<input type="password" value="oopif-secret">';
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto("http://parent.test/");
    await page.frameLocator("iframe").locator("input").waitFor({ state: "attached" });
    vi.spyOn(context, "newCDPSession").mockRejectedValue(new Error("Target closed"));
    await expect(takeSnapshot()).rejects.toThrow("couldn't be checked for hidden values");
  });

  it("retries when a represented iframe reloads with identical text during the final reread", async () => {
    let loads = 0;
    await page.route("http://reread.test/**", (route) => {
      const { pathname } = new URL(route.request().url());
      const body =
        pathname === "/child"
          ? `<button onclick="this.dataset.hit = 'load-${++loads}'">inner</button>`
          : `<iframe id="child" src="/child"></iframe>
            <iframe id="ad" style="display:none" srcdoc="ad"></iframe>`;
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto("http://reread.test/");
    await page.frameLocator("#child").getByRole("button").waitFor();
    const child = page.frames().find((frame) => frame.url().endsWith("/child"))!;
    const ariaSnapshot = page.ariaSnapshot.bind(page);
    let calls = 0;
    vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      calls += 1;
      if (calls === 1) {
        await page.evaluate("document.querySelector('#ad').remove()");
      } else if (calls === 2) {
        await child.goto("http://reread.test/child");
      }
      return ariaSnapshot(options);
    });
    const { accessibilityTree } = await takeSnapshot();
    expect(calls).toBeGreaterThan(2);
    await ServerBrowserPage.click(page, { locator: buttonLocator(accessibilityTree, "inner") });
    expect(await page.frameLocator("#child").getByRole("button").getAttribute("data-hit")).toBe(
      "load-2",
    );
  });

  it("accepts history updates but not a replaced document in a desktop cross-site iframe", async () => {
    await page.route("http://*.test/**", (route) => {
      const { hostname, pathname } = new URL(route.request().url());
      const body =
        hostname === "parent.test"
          ? '<iframe src="http://child.test/"></iframe>'
          : pathname === "/password"
            ? "<input type=password value=brief-pass>"
            : "<button>inner</button>";
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto("http://parent.test/");
    const child = page.frames()[1]!;
    // The desktop relay attaches to the page only.
    vi.spyOn(context, "newCDPSession").mockRejectedValue(
      new Error("Only this preview tab's page can be attached."),
    );
    const ariaSnapshot = page.ariaSnapshot.bind(page);
    const spy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await child.evaluate("history.replaceState(null, '', '#' + Math.random())");
      return ariaSnapshot(options);
    });
    expect((await takeSnapshot()).accessibilityTree).toContain('button "inner"');
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockImplementation(async (options) => {
      await child.goto("http://child.test/password");
      const tree = await ariaSnapshot(options);
      await child.goto("http://child.test/");
      return tree;
    });
    await expect(takeSnapshot()).rejects.toThrow("The page changed while capturing its snapshot");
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
      zoomFactor: 1,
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
      const settled = ServerBrowserPage.drag(
        page,
        { source: "#card", target: "#lane" },
        async () => {},
      ).then(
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

    const pointer = vi.fn(async () => {});
    await ServerBrowserPage.click(page, { selector: "#save" }, pointer);
    expect(pointer).toHaveBeenCalledWith({ x: 10, y: 10 }, "click");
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
