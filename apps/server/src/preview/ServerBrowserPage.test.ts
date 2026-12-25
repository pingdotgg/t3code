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

  it("identifies a stalled metrics read and cleans up capture listeners on timeout", async () => {
    expect(await stalledSnapshot({ stalled: "metrics", advanceMs: 10_000 })).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000, pendingStages: ["metrics"] },
    });

    const listeners = new Map<string, Set<unknown>>();
    const frame = {};
    const page = {
      viewportSize: () => ({ width: 1280, height: 800 }),
      mainFrame: () => frame,
      frames: () => [frame],
      on: (event: string, fn: unknown) => {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(fn);
      },
      off: (event: string, fn: unknown) => {
        listeners.get(event)?.delete(fn);
      },
      evaluate: async () => ({ url: "about:blank", title: "", loading: false, visibleText: "" }),
      ariaSnapshot: async () => "",
    } as unknown as Page;
    vi.useFakeTimers();
    try {
      const cdp = { send: () => never() } as unknown as CDPSession;
      const result = ServerBrowserPage.snapshot({
        page,
        cdp,
        renderScale: 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { timeoutMs: 10_000, pendingStages: ["frames"] },
      });
      // Only refsFor's single permanent listener per event remains; abandoned capture listeners were detached.
      expect(listeners.get("framenavigated")?.size).toBe(1);
      expect(listeners.get("framedetached")?.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("detaches late child CDP sessions after attach times out", async () => {
    vi.useFakeTimers();
    try {
      const detach = vi.fn(async () => {});
      const lateSession = Promise.withResolvers<CDPSession>();
      const childFrame = {
        isDetached: () => false,
        childFrames: () => [],
        parentFrame: () => mainFrame,
      };
      const mainFrame = {
        isDetached: () => false,
        childFrames: () => [childFrame],
        parentFrame: () => null,
      };
      let attachCalls = 0;
      const page = {
        viewportSize: () => ({ width: 1280, height: 800 }),
        mainFrame: () => mainFrame,
        frames: () => [mainFrame, childFrame],
        context: () => ({
          newCDPSession: () => {
            attachCalls += 1;
            return lateSession.promise;
          },
        }),
        on: () => {},
        off: () => {},
        evaluate: async () => ({ url: "about:blank", title: "", loading: false, visibleText: "" }),
        ariaSnapshot: async () => "",
      } as unknown as Page;
      const cdp = {
        send: async (method: string) => {
          if (method === "Page.captureScreenshot") return { data: "" };
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
          if (method === "Runtime.evaluate") return { result: { value: [] } };
          throw new Error(`Unexpected command: ${method}`);
        },
      } as unknown as CDPSession;
      const snap = ServerBrowserPage.snapshot({
        page,
        cdp,
        renderScale: 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(2_500);
      await snap;
      lateSession.resolve({ detach } as unknown as CDPSession);
      await vi.advanceTimersByTimeAsync(0);
      expect(attachCalls).toBeGreaterThan(0);
      expect(detach).toHaveBeenCalledTimes(attachCalls);
    } finally {
      vi.useRealTimers();
    }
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
      <iframe aria-hidden="true" srcdoc="<input type=password aria-label=hidden-attr value=aria-hidden-pass>"></iframe>
      <iframe srcdoc="<iframe srcdoc=&quot;<input type=password aria-label=nested value=nested-pass>&quot;></iframe>"></iframe>
      <iframe style="display:none" srcdoc="<input type=password value=hidden-echo-pass>"></iframe>
      <iframe id="blank" src="javascript:false"></iframe>
      <p>Order styled-pass-2 hidden-echo-pass</p>
      <script>
        // A frame that never commits a document, filled by its parent.
        blank.contentDocument.body.innerHTML = "<input type=password aria-label=blank value=blank-pass>";
        // Page script can't change the value the snapshot sees.
        Object.defineProperty(HTMLInputElement.prototype, "value", { get: () => "" });
      </script>`);
    await page.frameLocator("iframe[srcdoc]").first().getByRole("textbox").waitFor();
    await page.frameLocator('iframe[aria-hidden="true"]').getByRole("textbox").waitFor();
    await page
      .frameLocator("iframe[srcdoc]")
      .nth(2)
      .frameLocator("iframe")
      .getByRole("textbox")
      .waitFor();
    await ServerBrowserPage.type(page, { locator: "#pw", text: "typed-pass" });
    const result = await takeSnapshot();
    const tree = String(result.accessibilityTree);
    expect(tree).toContain('textbox "blank"');
    expect(tree).toContain('textbox "hidden-attr"');
    expect(tree).toContain('textbox "nested"');
    expect(tree).not.toMatch(
      /typed-pass|saved-pass|role-pass|styled-pass|editable-pass|frame-pass|aria-hidden-pass|quoted-pass|nested-pass|hidden-echo-pass|blank-pass/,
    );
    expect(result.visibleText).not.toContain("editable-pass");
    expect(result.visibleText).not.toContain("hidden-echo-pass");
    expect(result.visibleText).toContain("Order ••••••••-2 ••••••••");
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

  it("keeps snapshots and main-frame refs valid across hidden iframe churn and same-document navigation", async () => {
    await page.route("http://dynamic.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <button id="go" onclick="this.dataset.clicks = String(Number(this.dataset.clicks ?? 0) + 1)">Go</button>
          <iframe id="seed" style="display:none" srcdoc="<p>seed</p>"></iframe>`,
      }),
    );
    await page.goto("http://dynamic.test/");
    const originalAriaSnapshot = page.ariaSnapshot.bind(page);
    const sameDocSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await page.evaluate(`history.replaceState(null, "", "/step-2")`);
      return originalAriaSnapshot(options);
    });
    try {
      const sameDocResult = await takeSnapshot();
      expect(sameDocSpy).toHaveBeenCalledTimes(1);
      expect(page.url()).toBe("http://dynamic.test/step-2");
      expect(String(sameDocResult.accessibilityTree)).toContain('button "Go"');
    } finally {
      sameDocSpy.mockRestore();
    }

    let churned = false;
    const ariaSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await page.evaluate(`history.replaceState(null, "", "/step-2b")`);
      if (!churned) {
        churned = true;
        await page.evaluate(`(() => {
          document.getElementById("seed")?.remove();
          const hidden = document.createElement("iframe");
          hidden.id = "sync-a";
          hidden.style.display = "none";
          hidden.srcdoc = "<p>sync-a</p>";
          document.body.append(hidden);
          const zero = document.createElement("iframe");
          zero.id = "sync-b";
          zero.style.cssText = "width:0;height:0;border:0";
          zero.srcdoc = "<p>sync-b</p>";
          document.body.append(zero);
        })()`);
        await page.frameLocator("#sync-a").getByText("sync-a").waitFor({ state: "attached" });
        await page.frameLocator("#sync-b").getByText("sync-b").waitFor({ state: "attached" });
      }
      return originalAriaSnapshot(options);
    });
    try {
      const result = await takeSnapshot();
      expect(ariaSpy).toHaveBeenCalledTimes(2);
      const goLocator = buttonLocator(result.accessibilityTree, "Go");

      await page.evaluate(`(() => {
        history.pushState(null, "", "/step-3");
        document.getElementById("seed")?.remove();
        const extra = document.createElement("iframe");
        extra.style.display = "none";
        extra.srcdoc = "<p>sync-c</p>";
        document.body.append(extra);
        extra.remove();
      })()`);
      await ServerBrowserPage.click(page, { locator: goLocator, timeoutMs: 1_000 });
      expect(await page.locator("#go").getAttribute("data-clicks")).toBe("1");
    } finally {
      ariaSpy.mockRestore();
    }
  });

  it("scopes child-iframe ref revocation, keeps child pushState valid, and rejects mid-snapshot password changes", async () => {
    await page.route("http://widget.example/one", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <button id="in" onclick="this.dataset.clicks = String(Number(this.dataset.clicks ?? 0) + 1)">inner</button>
          <input id="cpw" type="password" value="child-secret">
          <p>Example [ref=e2]</p>
          <iframe id="deep" srcdoc="<button id='deep-btn'>deep</button>"></iframe>`,
      }),
    );
    await page.route("http://widget.example/two**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<button id="in">inner</button><p>two</p>`,
      }),
    );
    await page.route("http://host.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `
          <button id="out" onclick="this.dataset.clicked='yes'">outer</button>
          <input id="pw" type="password" value="pw-0">
          <iframe id="hid-sib" style="display:none" src="http://widget.example/two"></iframe>
          <iframe id="vis-hid-sib" style="visibility:hidden;width:200px;height:100px" src="http://widget.example/two"></iframe>
          <iframe id="child" src="http://widget.example/one"></iframe>`,
      }),
    );
    await page.goto("http://host.test/");
    await page.frameLocator("#child").frameLocator("#deep").getByRole("button").waitFor();

    // Same-document history updates in the visible child keep the capture on attempt 1,
    // and a transient hidden-sibling navigation recovers cleanly via retry.
    const originalAriaForVisHid = page.ariaSnapshot.bind(page);
    const childFrameBefore = page
      .frames()
      .find((frame) => frame.url() === "http://widget.example/one")!;
    let visHidStep = 0;
    const visHidSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      visHidStep += 1;
      await childFrameBefore.evaluate(
        `history.replaceState(null, "", "/one?in-cap=${visHidStep}")`,
      );
      if (visHidStep === 1) {
        await page.evaluate(
          `document.getElementById("vis-hid-sib").src = "http://widget.example/two?in-cap=1"`,
        );
      }
      return originalAriaForVisHid(options);
    });
    let first: Awaited<ReturnType<typeof takeSnapshot>>;
    try {
      first = await takeSnapshot();
    } finally {
      visHidSpy.mockRestore();
    }
    expect(String(first.accessibilityTree)).not.toContain("child-secret");
    const outerLocator = buttonLocator(first.accessibilityTree, "outer");
    const innerLocator = buttonLocator(first.accessibilityTree, "inner");
    const deepLocator = buttonLocator(first.accessibilityTree, "deep");

    // Same-document history update inside the child and cross-doc nav of hidden siblings (display:none and visibility:hidden) keep the child ref valid,
    // while hidden sibling replaceState to the same URL cannot mask cross-doc navigation of the published child.
    const childFrame = page
      .frames()
      .find((frame) => frame.url().startsWith("http://widget.example/one"))!;
    const hidSibFrame = page
      .frames()
      .find((frame) => frame.url().startsWith("http://widget.example/two"))!;
    await childFrame.evaluate(`history.replaceState(null, "", "/one?step=2")`);
    await page.evaluate(`(() => {
      document.getElementById("hid-sib").src = "http://widget.example/two?r=1";
      document.getElementById("vis-hid-sib").src = "http://widget.example/two?r=2";
    })()`);
    await ServerBrowserPage.click(page, { locator: innerLocator, timeoutMs: 1_000 });
    expect(await page.frameLocator("#child").locator("#in").getAttribute("data-clicks")).toBe("1");

    // A timed-out document probe on a paused renderer must not permanently invalidate valid iframe refs.
    await cdp.send("Debugger.enable");
    const paused = new Promise<void>((resolve) => cdp.once("Debugger.paused", () => resolve()));
    const pausedEval = cdp.send("Runtime.evaluate", { expression: "debugger" }).catch(() => {});
    try {
      await paused;
      await expect(
        ServerBrowserPage.click(page, { locator: innerLocator, timeoutMs: 30 }),
      ).rejects.toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    } finally {
      await cdp.send("Debugger.resume").catch(() => {});
      await pausedEval;
      await cdp.send("Debugger.disable");
    }
    await ServerBrowserPage.click(page, { locator: innerLocator, timeoutMs: 1_000 });
    expect(await page.frameLocator("#child").locator("#in").getAttribute("data-clicks")).toBe("2");

    // Cross-document navigation of the outer child (even after a hidden sibling replaceState to the same URL + native ariaSnapshot refresh)
    // revokes both child and nested refs, not main refs (even with spoofed "[ref=e2]" text).
    await hidSibFrame.evaluate(`history.replaceState(null, "", "/two")`);
    await page.evaluate(`document.getElementById("child").src = "http://widget.example/two"`);
    await page.frameLocator("#child").getByText("two").waitFor();
    await page.ariaSnapshot({ mode: "ai", boxes: true });

    await expect(ServerBrowserPage.click(page, { locator: innerLocator })).rejects.toThrow(/stale/);
    await expect(ServerBrowserPage.click(page, { locator: deepLocator })).rejects.toThrow(/stale/);
    await ServerBrowserPage.click(page, { locator: outerLocator, timeoutMs: 1_000 });
    expect(await page.locator("#out").getAttribute("data-clicked")).toBe("yes");

    // Mid-snapshot password change in main frame still rejects.
    const originalAriaSnapshot = page.ariaSnapshot.bind(page);
    let step = 0;
    const ariaSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      step += 1;
      await page.evaluate(`document.getElementById("pw").value = ${JSON.stringify(`pw-${step}`)}`);
      return originalAriaSnapshot(options);
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      ariaSpy.mockRestore();
    }
  });

  it("never leaks passwords when an iframe hides, appears, mutates, or fails CDP isolation mid-snapshot", async () => {
    // 0. Hidden same-process iframe with zero visible iframes still masks passwords echoed in the parent,
    // rejects newly populated hidden passwords during ariaSnapshot, and fails closed when createIsolatedWorld fails.
    await page.setContent(
      `<p id="echo">echo-123</p><iframe id="hid-echo" style="display:none" srcdoc="<input id=hpw type=password value=echo-123>"></iframe>`,
    );
    const echoResult = await takeSnapshot();
    expect(echoResult.visibleText).not.toContain("echo-123");
    expect(String(echoResult.accessibilityTree)).not.toContain("echo-123");

    const originalAriaSnapshot = page.ariaSnapshot.bind(page);
    await page.setContent(
      `<p id="echo"></p><iframe id="hid-pop" style="display:none" srcdoc="<input id=hpw type=password value=''>"></iframe>`,
    );
    const hidPopFrame = page.frames().find((frame) => frame !== page.mainFrame())!;
    let hidPopStep = 0;
    const hidPopSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      hidPopStep += 1;
      const secret = `new-hidden-secret-${hidPopStep}`;
      await hidPopFrame.evaluate(
        `document.getElementById("hpw").value = ${JSON.stringify(secret)}`,
      );
      await page.evaluate(
        `document.getElementById("echo").textContent = ${JSON.stringify(secret)}`,
      );
      return originalAriaSnapshot(options);
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      hidPopSpy.mockRestore();
    }

    const origSend0 = cdp.send.bind(cdp);
    const { frameTree: echoTree } = await origSend0("Page.getFrameTree");
    const echoMainId = echoTree.frame.id;
    const hidFailSpy = vi.spyOn(cdp, "send").mockImplementation(((
      method: string,
      params?: unknown,
    ) => {
      if (
        method === "Page.createIsolatedWorld" &&
        typeof params === "object" &&
        params !== null &&
        "frameId" in params &&
        (params as { frameId?: string }).frameId !== echoMainId
      ) {
        return Promise.reject(
          new Error("Protocol error (Page.createIsolatedWorld): No frame for given id found"),
        );
      }
      return origSend0(method as Parameters<CDPSession["send"]>[0], params as never);
    }) as CDPSession["send"]);
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      hidFailSpy.mockRestore();
    }

    // 0b. Appending a hidden iframe with a password echoed in the parent during ariaSnapshot must fail closed (never leak).
    await page.setContent(`<p id="echo-new"></p>`);
    let appendStep = 0;
    const appendSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      appendStep += 1;
      const secret = `appended-secret-${appendStep}`;
      await page.evaluate(`(() => {
        const f = document.createElement("iframe");
        f.style.display = "none";
        f.srcdoc = '<input type="password" value="${secret}">';
        document.body.append(f);
        document.getElementById("echo-new").textContent = ${JSON.stringify(secret)};
      })()`);
      await page.frames().at(-1)!.waitForLoadState();
      return originalAriaSnapshot(options);
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      appendSpy.mockRestore();
    }

    // 1. Visible iframe becomes display:none right after ariaSnapshot returns.
    await page.setContent(`
      <iframe id="hide-me" srcdoc="<input type=password aria-label=HidePw value=hide-secret><div style='-webkit-text-security:disc' contenteditable>hide-styled</div>"></iframe>
      <iframe id="pop-me" style="display:none" srcdoc="<input type=password aria-label=PopPw value=pop-secret>"></iframe>`);
    await page.frameLocator("#hide-me").getByRole("textbox").waitFor();

    const hideSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      const tree = await originalAriaSnapshot(options);
      await page.evaluate(`document.getElementById("hide-me").style.display = "none"`);
      return tree;
    });
    try {
      const result = await takeSnapshot();
      const tree = String(result.accessibilityTree);
      expect(tree).toContain('textbox "HidePw"');
      expect(tree).not.toMatch(/hide-secret|hide-styled/);
    } finally {
      hideSpy.mockRestore();
    }

    // 2. Hidden iframe appearing during ariaSnapshot and hiding again before verification never leaks its password.
    await page.evaluate(`document.getElementById("hide-me").style.display = "none"`);
    const popSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await page.evaluate(`document.getElementById("pop-me").style.display = "block"`);
      const tree = await originalAriaSnapshot(options);
      await page.evaluate(`document.getElementById("pop-me").style.display = "none"`);
      return tree;
    });
    try {
      const popResult = await takeSnapshot();
      const tree = String(popResult.accessibilityTree);
      expect(tree).toContain('textbox "PopPw"');
      expect(tree).not.toContain("pop-secret");
    } finally {
      popSpy.mockRestore();
    }
    await page.evaluate(`document.getElementById("hide-me").style.display = ""`);

    // 3. Password mutation inside a child iframe during ariaSnapshot rejects.
    let childStep = 0;
    const childFrame = page
      .frames()
      .find((frame) => frame !== page.mainFrame() && frame.url() === "about:srcdoc")!;
    const childSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      childStep += 1;
      await childFrame.evaluate(
        `document.querySelector("input").value = ${JSON.stringify(`child-mut-${childStep}`)}`,
      );
      return originalAriaSnapshot(options);
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      childSpy.mockRestore();
    }

    // 4. Desktop CdpRelay OOPIF alongside a same-process iframe whose createIsolatedWorld fails must fail closed.
    await page.setContent(`
      <iframe id="oopif-sim" srcdoc="<p>oopif</p>"></iframe>
      <iframe id="same-fail" srcdoc="<input type=password aria-label=SamePw value=same-fail-secret>"></iframe>`);
    await page.frameLocator("#same-fail").getByRole("textbox").waitFor();
    const oopifSimFrame = await (await page.locator("#oopif-sim").elementHandle())!.contentFrame();
    const origNewCdp = context.newCDPSession.bind(context);
    const newCdpSpy = vi.spyOn(context, "newCDPSession").mockImplementation(async (target) => {
      if (target === oopifSimFrame) {
        throw new Error("Only this preview tab's page can be attached.");
      }
      return origNewCdp(target);
    });
    const origSend = cdp.send.bind(cdp);
    const { frameTree } = await origSend("Page.getFrameTree");
    const mainFrameId = frameTree.frame.id;
    const sendSpy = vi.spyOn(cdp, "send").mockImplementation(((
      method: string,
      params?: unknown,
    ) => {
      if (
        method === "Page.createIsolatedWorld" &&
        typeof params === "object" &&
        params !== null &&
        "frameId" in params &&
        (params as { frameId?: string }).frameId !== mainFrameId
      ) {
        return Promise.reject(
          new Error("Protocol error (Page.createIsolatedWorld): No frame for given id found"),
        );
      }
      return origSend(method as Parameters<CDPSession["send"]>[0], params as never);
    }) as CDPSession["send"]);
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      sendSpy.mockRestore();
      newCdpSpy.mockRestore();
    }

    // 5. Repeated visibility swaps between two same-process siblings across ariaSnapshot must never leak,
    // and refs issued in a newly visible child must still be revoked when that child navigates afterwards.
    await page.setContent(`
      <iframe id="swap-a" srcdoc="<p>ad</p>"></iframe>
      <iframe id="swap-b" style="display:none" srcdoc="<button>SwapAction</button><input type=password aria-label=SwapPw value=swap-secret>"></iframe>`);
    await page.frameLocator("#swap-a").getByText("ad").waitFor();
    const swapAriaSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await page.evaluate(`(() => {
        document.getElementById("swap-a").style.display = "none";
        document.getElementById("swap-b").style.display = "block";
      })()`);
      const tree = await originalAriaSnapshot(options);
      await page.evaluate(`(() => {
        document.getElementById("swap-a").style.display = "block";
        document.getElementById("swap-b").style.display = "none";
      })()`);
      return tree;
    });
    let swapResult: Awaited<ReturnType<typeof takeSnapshot>>;
    try {
      swapResult = await takeSnapshot();
      const tree = String(swapResult.accessibilityTree);
      expect(tree).toContain('textbox "SwapPw"');
      expect(tree).not.toContain("swap-secret");
    } finally {
      swapAriaSpy.mockRestore();
    }
    const swapActionLocator = buttonLocator(swapResult.accessibilityTree, "SwapAction");
    await page.evaluate(`(() => {
      document.getElementById("swap-b").style.display = "block";
      document.getElementById("swap-b").srcdoc = "<button>Replacement</button>";
    })()`);
    await page.frameLocator("#swap-b").getByText("Replacement").waitFor();
    await expect(ServerBrowserPage.click(page, { locator: swapActionLocator })).rejects.toThrow(
      /stale/,
    );

    // 6. Newly visible child (staying visible after ariaSnapshot) also revokes its ref on cross-doc nav,
    // and invalidateRefs during hasCrossDocChildNavigation's flush must not publish invalidated refs.
    await page.setContent(`
      <button>MainBtn</button>
      <iframe id="vis-a" srcdoc="<p>ad</p>"></iframe>
      <iframe id="vis-b" style="display:none" srcdoc="<button>NewlyVisible</button>"></iframe>`);
    await page.frameLocator("#vis-a").getByText("ad").waitFor();
    const revealNewSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await page.evaluate(`(() => {
        document.getElementById("vis-a").style.display = "none";
        document.getElementById("vis-b").style.display = "block";
      })()`);
      return originalAriaSnapshot(options);
    });
    let revealedResult: Awaited<ReturnType<typeof takeSnapshot>>;
    try {
      revealedResult = await takeSnapshot();
    } finally {
      revealNewSpy.mockRestore();
    }
    const newlyVisibleLocator = buttonLocator(revealedResult.accessibilityTree, "NewlyVisible");
    await page.evaluate(
      `document.getElementById("vis-b").srcdoc = "<button>AfterNav</button><p>navigated</p>"`,
    );
    await page.frameLocator("#vis-b").getByText("navigated").waitFor();
    // Even after refreshing Playwright's native refs directly, the old T3 ref must still be rejected as stale.
    await originalAriaSnapshot({ mode: "ai", boxes: true });
    await expect(ServerBrowserPage.click(page, { locator: newlyVisibleLocator })).rejects.toThrow(
      /stale/,
    );

    const origEvaluate = page.evaluate.bind(page);
    const invalidateEvalSpy = vi.spyOn(page, "evaluate").mockImplementation(((
      fn: unknown,
      arg?: unknown,
    ) => {
      if (typeof fn === "string" && fn.includes("visibleText")) {
        ServerBrowserPage.invalidateRefs(page);
      }
      return origEvaluate(fn as never, arg as never);
    }) as Page["evaluate"]);
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      invalidateEvalSpy.mockRestore();
    }

    // 7. An initially empty hidden password field populated, echoed into the parent, and replaced during ariaSnapshot must reject.
    await page.setContent(`
      <p id="echo-empty"></p>
      <iframe id="empty-pw" style="display:none" srcdoc="<input id=pw type=password value=''>"></iframe>`);
    await page.frameLocator("#empty-pw").locator("#pw").waitFor({ state: "attached" });
    const emptyPwSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await page.evaluate(`(() => {
        const frame = document.getElementById("empty-pw");
        frame.contentDocument.getElementById("pw").value = "late-empty-secret";
        document.getElementById("echo-empty").textContent = "late-empty-secret";
      })()`);
      const tree = await originalAriaSnapshot(options);
      await page.evaluate(`(() => {
        document.getElementById("empty-pw")?.remove();
        const fresh = document.createElement("iframe");
        fresh.id = "empty-pw";
        fresh.style.display = "none";
        fresh.srcdoc = "<input id=pw type=password value=''>";
        document.body.append(fresh);
      })()`);
      await page.frameLocator("#empty-pw").locator("#pw").waitFor({ state: "attached" });
      return tree;
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      emptyPwSpy.mockRestore();
    }

    // 8. Desktop CdpRelay OOPIF navigating right after ariaSnapshot rejects, and newly attached srcdoc children under it are verified.
    await page.setContent(`
      <p id="desktop-echo"></p>
      <iframe id="desktop-oopif" srcdoc="<button>DesktopOld</button><input type=password aria-label=DesktopPw value=desktop-secret-1>"></iframe>`);
    await page.frameLocator("#desktop-oopif").getByRole("button", { name: "DesktopOld" }).waitFor();
    const desktopOopifFrame = await (await page
      .locator("#desktop-oopif")
      .elementHandle())!.contentFrame();
    const origDesktopNewCdp = context.newCDPSession.bind(context);
    const desktopRefuseSpy = vi
      .spyOn(context, "newCDPSession")
      .mockImplementation(async (target) => {
        if (target === desktopOopifFrame) {
          throw new Error("Only this preview tab's page can be attached.");
        }
        return origDesktopNewCdp(target);
      });
    const desktopNavSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      const tree = await originalAriaSnapshot(options);
      await page.evaluate(
        `document.getElementById("desktop-oopif").srcdoc = "<button>DesktopNew</button><p>navd</p>"`,
      );
      await page.frameLocator("#desktop-oopif").getByText("navd").waitFor();
      return tree;
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      desktopNavSpy.mockRestore();
    }
    const desktopChildSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await page.evaluate(`(() => {
        const doc = document.getElementById("desktop-oopif").contentDocument;
        doc.getElementById("nested-desktop-pw")?.remove();
        const nested = doc.createElement("iframe");
        nested.id = "nested-desktop-pw";
        nested.style.display = "none";
        nested.srcdoc = "<input type=password value=desktop-nested-secret>";
        doc.body.append(nested);
        document.getElementById("desktop-echo").textContent = "desktop-nested-secret";
      })()`);
      await page
        .frameLocator("#desktop-oopif")
        .frameLocator("#nested-desktop-pw")
        .locator("input")
        .waitFor({ state: "attached" });
      return originalAriaSnapshot(options);
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      desktopChildSpy.mockRestore();
      desktopRefuseSpy.mockRestore();
    }

    // 9. Initially field-free hidden iframe acquiring a password, echoing it to the parent, and being replaced or navigated during capture must reject.
    await page.setContent(`
      <p id="echo-fieldfree"></p>
      <iframe id="fieldfree-hid" style="display:none" srcdoc="<p>empty</p>"></iframe>`);
    await page.frameLocator("#fieldfree-hid").getByText("empty").waitFor({ state: "attached" });
    const fieldFreeReplaceSpy = vi
      .spyOn(page, "ariaSnapshot")
      .mockImplementation(async (options) => {
        await page.evaluate(`(() => {
          const doc = document.getElementById("fieldfree-hid").contentDocument;
          const pw = doc.createElement("input");
          pw.type = "password";
          pw.value = "fieldfree-secret";
          doc.body.append(pw);
          document.getElementById("echo-fieldfree").textContent = "fieldfree-secret";
        })()`);
        const tree = await originalAriaSnapshot(options);
        await page.evaluate(`(() => {
          document.getElementById("fieldfree-hid")?.remove();
          const fresh = document.createElement("iframe");
          fresh.id = "fieldfree-hid";
          fresh.style.display = "none";
          fresh.srcdoc = "<p>empty</p>";
          document.body.append(fresh);
        })()`);
        await page.frameLocator("#fieldfree-hid").getByText("empty").waitFor({ state: "attached" });
        return tree;
      });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      fieldFreeReplaceSpy.mockRestore();
    }

    let fieldFreeNavStep = 0;
    const fieldFreeNavSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      fieldFreeNavStep += 1;
      await page.evaluate(`(() => {
        const doc = document.getElementById("fieldfree-hid").contentDocument;
        const pw = doc.createElement("input");
        pw.type = "password";
        pw.value = "fieldfree-nav-secret";
        doc.body.append(pw);
        document.getElementById("echo-fieldfree").textContent = "fieldfree-nav-secret";
      })()`);
      const tree = await originalAriaSnapshot(options);
      await page.evaluate(
        `document.getElementById("fieldfree-hid").srcdoc = "<p>clean-${fieldFreeNavStep}</p>"`,
      );
      await page
        .frameLocator("#fieldfree-hid")
        .getByText(`clean-${fieldFreeNavStep}`)
        .waitFor({ state: "attached" });
      return tree;
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      fieldFreeNavSpy.mockRestore();
    }

    // 10. A filled same-process frame navigating between openReaders and ariaSnapshot to a page whose password is then cleared must reject.
    await page.setContent(`<iframe id="pre-nav" srcdoc="<button>Doc1</button><p>d1</p>"></iframe>`);
    await page.frameLocator("#pre-nav").getByText("d1").waitFor();
    let preNavStep = 0;
    const preNavSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      preNavStep += 1;
      await page.evaluate(
        `document.getElementById("pre-nav").srcdoc = "<button>Doc2</button><input id=pw type=password aria-label=NavPw value=nav-secret-${preNavStep}>"`,
      );
      await page.frameLocator("#pre-nav").locator("#pw").waitFor();
      const tree = await originalAriaSnapshot(options);
      await page.evaluate(
        `document.getElementById("pre-nav").contentDocument.getElementById("pw").value = ""`,
      );
      return tree;
    });
    try {
      await expect(takeSnapshot()).rejects.toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("The page changed while capturing its snapshot"),
      });
    } finally {
      preNavSpy.mockRestore();
    }

    // 11. Masking values observed on an earlier retry attempt remain masked if the password iframe detaches before a later retry succeeds.
    await page.setContent(`
      <p id="retry-echo">retry-secret-value</p>
      <iframe id="retry-other" style="display:none" srcdoc="<p>other</p>"></iframe>
      <iframe id="retry-pw" style="display:none" srcdoc="<input type=password value=retry-secret-value>"></iframe>`);
    await page.frameLocator("#retry-pw").locator("input").waitFor({ state: "attached" });
    let retryStep = 0;
    const retryMaskSpy = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      retryStep += 1;
      if (retryStep === 1) {
        await page.evaluate(`document.getElementById("retry-other")?.remove()`);
      } else if (retryStep === 2) {
        await page.evaluate(`document.getElementById("retry-pw")?.remove()`);
      }
      return originalAriaSnapshot(options);
    });
    try {
      const retryResult = await takeSnapshot();
      expect(retryStep).toBe(3);
      expect(retryResult.visibleText).not.toContain("retry-secret-value");
      expect(String(retryResult.accessibilityTree)).not.toContain("retry-secret-value");
    } finally {
      retryMaskSpy.mockRestore();
    }
  });

  it("scopes site-isolated OOPIF navigation to its root frame and revokes refs on process swap", async () => {
    const isolated = await chromium.launch({ headless: true, args: ["--site-per-process"] });
    try {
      const isoContext = await isolated.newContext();
      const isoPage = await isoContext.newPage();
      const isoCdp = await isoContext.newCDPSession(isoPage);
      await isoPage.route("http://hid.example/**", (route) =>
        route.fulfill({ contentType: "text/html", body: "<p>hidden</p>" }),
      );
      await isoPage.route("http://oopif.example/one", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `
            <button id="ob" onclick="this.dataset.clicks = String(Number(this.dataset.clicks ?? 0) + 1)">OOPIF Action</button>
            <input type="password" aria-label="OopifPw" value="oopif-secret">
            <iframe id="hid-desc" style="display:none" src="http://hid.example/0"></iframe>`,
        }),
      );
      await isoPage.route("http://other.example/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<button>SwapBtn</button><input type="password" aria-label="HiddenOopifPw" value="hidden-oopif-secret"><p>swapped</p>`,
        }),
      );
      await isoPage.route("http://parent.test/same", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<button>SwapBtn</button><p>back-same</p>`,
        }),
      );
      await isoPage.route("http://parent.test/root", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `
            <iframe id="oopif" src="http://oopif.example/one"></iframe>
            <iframe id="swapper" src="http://parent.test/same"></iframe>
            <iframe id="hid-oopif" style="display:none" src="http://other.example/hidden"></iframe>`,
        }),
      );
      await isoPage.goto("http://parent.test/root");
      await isoPage.frameLocator("#oopif").getByRole("button", { name: "OOPIF Action" }).waitFor();
      await isoPage.frameLocator("#swapper").getByRole("button", { name: "SwapBtn" }).waitFor();

      const snap = () =>
        ServerBrowserPage.snapshot({
          page: isoPage,
          cdp: isoCdp,
          renderScale: 1,
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
        });

      // A transient hidden descendant navigation inside the OOPIF recovers via retry,
      // and post-capture navigation of that hidden descendant keeps the visible OOPIF ref valid.
      const oopifFrame = isoPage
        .frames()
        .find((frame) => frame.url() === "http://oopif.example/one")!;
      const origAria = isoPage.ariaSnapshot.bind(isoPage);
      let hidDescNavigated = false;
      const ariaSpy = vi.spyOn(isoPage, "ariaSnapshot").mockImplementation(async (options) => {
        if (!hidDescNavigated) {
          hidDescNavigated = true;
          await oopifFrame.evaluate(
            `document.getElementById("hid-desc").src = "http://hid.example/1"`,
          );
        }
        return origAria(options);
      });
      let first: Awaited<ReturnType<typeof snap>>;
      try {
        first = await snap();
      } finally {
        ariaSpy.mockRestore();
      }
      expect(String(first.accessibilityTree)).toContain('textbox "OopifPw"');
      expect(String(first.accessibilityTree)).not.toContain("oopif-secret");
      const oopifBtn = buttonLocator(first.accessibilityTree, "OOPIF Action");
      const swapBtn = buttonLocator(first.accessibilityTree, "SwapBtn");

      await oopifFrame.evaluate(`document.getElementById("hid-desc").src = "http://hid.example/2"`);
      await ServerBrowserPage.click(isoPage, { locator: oopifBtn, timeoutMs: 1_000 });
      expect(await isoPage.frameLocator("#oopif").locator("#ob").getAttribute("data-clicks")).toBe(
        "1",
      );

      // Navigating a same-process child cross-site into an OOPIF (Page.frameDetached reason="swap") must revoke its ref as stale.
      await isoPage.evaluate(`document.getElementById("swapper").src = "http://other.example/"`);
      await isoPage.frameLocator("#swapper").getByText("swapped").waitFor();
      await expect(ServerBrowserPage.click(isoPage, { locator: swapBtn })).rejects.toThrow(/stale/);

      // Navigating an OOPIF back into the parent's origin closes its CDP session and must revoke its ref and evict the cached session.
      const beforeReturn = await snap();
      const oopifBtnBeforeReturn = buttonLocator(beforeReturn.accessibilityTree, "OOPIF Action");
      await isoPage.evaluate(`document.getElementById("oopif").src = "http://parent.test/same"`);
      await isoPage.frameLocator("#oopif").getByText("back-same").waitFor();
      await expect(
        ServerBrowserPage.click(isoPage, { locator: oopifBtnBeforeReturn }),
      ).rejects.toThrow(/stale/);
      const afterReturn = await snap();
      expect(String(afterReturn.accessibilityTree)).toContain('button "SwapBtn"');

      // A previously hidden OOPIF becoming visible mid-snapshot (and even navigating back into the parent's process with a password) never leaks plaintext.
      await isoPage.route("http://parent.test/secret", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<input type="password" aria-label="SwappedInPw" value="swapped-in-secret">`,
        }),
      );
      const revealSpy = vi.spyOn(isoPage, "ariaSnapshot").mockImplementation(async (options) => {
        await isoPage.evaluate(`(() => {
          const f = document.getElementById("hid-oopif");
          f.style.display = "block";
          f.src = "http://parent.test/secret";
        })()`);
        await isoPage.frameLocator("#hid-oopif").getByRole("textbox").waitFor();
        return origAria(options);
      });
      try {
        await expect(snap()).rejects.toMatchObject({
          tag: "PreviewAutomationExecutionError",
          message: expect.stringContaining("The page changed while capturing its snapshot"),
        });
      } finally {
        revealSpy.mockRestore();
      }

      // A hidden OOPIF (zero visible iframes) still masks its password when echoed in the parent page,
      // and a failed newCDPSession on a still-attached hidden OOPIF fails closed instead of leaking.
      await isoPage.route("http://parent.test/echo-oopif**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<p>hidden-oopif-secret</p><iframe style="display:none" src="http://other.example/hidden"></iframe>`,
        }),
      );
      await isoPage.goto("http://parent.test/echo-oopif");
      const hiddenOopifEcho = await snap();
      expect(hiddenOopifEcho.visibleText).not.toContain("hidden-oopif-secret");
      expect(String(hiddenOopifEcho.accessibilityTree)).not.toContain("hidden-oopif-secret");

      await isoPage.goto("http://parent.test/echo-oopif?fresh=1");
      const origIsoNewCdp = isoContext.newCDPSession.bind(isoContext);
      const failAttachSpy = vi
        .spyOn(isoContext, "newCDPSession")
        .mockImplementation(async (target) => {
          if (target !== isoPage) throw new Error("Target closed");
          return origIsoNewCdp(target);
        });
      try {
        await expect(snap()).rejects.toMatchObject({
          tag: "PreviewAutomationExecutionError",
          message: expect.stringContaining("The page changed while capturing its snapshot"),
        });
      } finally {
        failAttachSpy.mockRestore();
      }

      // A transient hidden cross-site ad iframe insertion during capture recovers cleanly via retry without breaking a visible sibling.
      await isoPage.route("http://ad-churn.example/**", (route) =>
        route.fulfill({ contentType: "text/html", body: `<p>ad</p>` }),
      );
      await isoPage.route("http://parent.test/with-vis", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<iframe id="stable" src="http://parent.test/same"></iframe>`,
        }),
      );
      await isoPage.goto("http://parent.test/with-vis");
      await isoPage.frameLocator("#stable").getByRole("button", { name: "SwapBtn" }).waitFor();
      let adStep = 0;
      const adChurnSpy = vi.spyOn(isoPage, "ariaSnapshot").mockImplementation(async (options) => {
        adStep += 1;
        if (adStep === 1) {
          await isoPage.evaluate(`(() => {
            const f = document.createElement("iframe");
            f.style.display = "none";
            f.src = "http://ad-churn.example/s1";
            document.body.append(f);
          })()`);
        }
        return origAria(options);
      });
      try {
        const stableSnap = await snap();
        expect(String(stableSnap.accessibilityTree)).toContain('button "SwapBtn"');
      } finally {
        adChurnSpy.mockRestore();
      }

      // Mixed nested frame tree (main -> OOPIF -> [nested OOPIF + same-process srcdoc child]) captures cleanly and masks nested secrets.
      await isoPage.route("http://mixed-c.test/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<input type="password" aria-label="NestedOopifPw" value="nested-oopif-secret">`,
        }),
      );
      await isoPage.route("http://mixed-b.example/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `
            <button>OuterMixed</button>
            <iframe src="http://mixed-c.test/"></iframe>
            <iframe srcdoc="<button>MiddleMixed</button>"></iframe>`,
        }),
      );
      await isoPage.route("http://mixed-a.test/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<iframe src="http://mixed-b.example/"></iframe>`,
        }),
      );
      await isoPage.goto("http://mixed-a.test/");
      await isoPage
        .frameLocator("iframe")
        .frameLocator('iframe[src="http://mixed-c.test/"]')
        .getByRole("textbox")
        .waitFor();
      const mixedSnap = await snap();
      const mixedTree = String(mixedSnap.accessibilityTree);
      expect(mixedTree).toContain('button "OuterMixed"');
      expect(mixedTree).toContain('button "MiddleMixed"');
      expect(mixedTree).toContain('textbox "NestedOopifPw"');
      expect(mixedTree).not.toContain("nested-oopif-secret");

      // A hidden OOPIF detaching between snapshots keeps main-frame refs valid, while detaching during capture rejects.
      await isoPage.route("http://hid-oopif-nested.example/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<p>ad</p><iframe srcdoc="<p>nested-ad</p>"></iframe>`,
        }),
      );
      await isoPage.route("http://parent.test/hid-oopif-detach", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<button id="alive" onclick="this.dataset.clicks = String(Number(this.dataset.clicks ?? 0) + 1)">StillAlive</button><iframe id="bye-oopif" style="display:none" src="http://hid-oopif-nested.example/0"></iframe>`,
        }),
      );
      await isoPage.goto("http://parent.test/hid-oopif-detach");
      await isoPage
        .frameLocator("#bye-oopif")
        .frameLocator("iframe")
        .getByText("nested-ad")
        .waitFor({ state: "attached" });
      const beforeOopifDetach = await snap();
      const aliveLocator = buttonLocator(beforeOopifDetach.accessibilityTree, "StillAlive");
      await isoPage.evaluate(`document.getElementById("bye-oopif")?.remove()`);
      await ServerBrowserPage.click(isoPage, { locator: aliveLocator, timeoutMs: 1_000 });
      expect(await isoPage.locator("#alive").getAttribute("data-clicks")).toBe("1");

      // A same-process iframe swapping cross-site and returning with its original frameId carrying a password must reject.
      await isoPage.route("http://parent.test/roundtrip-pw", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<input type="password" aria-label="RoundtripPw" value="roundtrip-secret">`,
        }),
      );
      await isoPage.route("http://parent.test/roundtrip-host", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<p id="rt-echo"></p><iframe id="rt" style="display:none" src="http://parent.test/same"></iframe>`,
        }),
      );
      await isoPage.goto("http://parent.test/roundtrip-host");
      await isoPage.frameLocator("#rt").getByText("back-same").waitFor({ state: "attached" });
      const roundtripSpy = vi.spyOn(isoPage, "ariaSnapshot").mockImplementation(async (options) => {
        await isoPage.evaluate(`document.getElementById("rt").src = "http://ad-churn.example/hop"`);
        await isoPage.frameLocator("#rt").getByText("ad").waitFor({ state: "attached" });
        await isoPage.evaluate(`(() => {
          document.getElementById("rt").src = "http://parent.test/roundtrip-pw";
          document.getElementById("rt-echo").textContent = "roundtrip-secret";
        })()`);
        await isoPage.frameLocator("#rt").locator("input").waitFor({ state: "attached" });
        return origAria(options);
      });
      try {
        await expect(snap()).rejects.toMatchObject({
          tag: "PreviewAutomationExecutionError",
          message: expect.stringContaining("The page changed while capturing its snapshot"),
        });
      } finally {
        roundtripSpy.mockRestore();
      }

      // A transient swap of a hidden about:blank iframe to a password-free OOPIF recovers via retry,
      // while swapping to one whose password is echoed in the parent rejects.
      await isoPage.route("http://parent.test/swap-hidden", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<p id="swap-echo"></p><button>MainOk</button><iframe id="blank-ad" style="display:none"></iframe>`,
        }),
      );
      await isoPage.goto("http://parent.test/swap-hidden");
      let cleanSwapped = false;
      const cleanSwapSpy = vi.spyOn(isoPage, "ariaSnapshot").mockImplementation(async (options) => {
        if (!cleanSwapped) {
          cleanSwapped = true;
          await isoPage.evaluate(
            `document.getElementById("blank-ad").src = "http://ad-churn.example/swapped"`,
          );
          await isoPage.frameLocator("#blank-ad").getByText("ad").waitFor({ state: "attached" });
        }
        return origAria(options);
      });
      try {
        const swappedOk = await snap();
        expect(String(swappedOk.accessibilityTree)).toContain('button "MainOk"');
      } finally {
        cleanSwapSpy.mockRestore();
      }

      await isoPage.goto("http://parent.test/swap-hidden");
      const pwSwapSpy = vi.spyOn(isoPage, "ariaSnapshot").mockImplementation(async (options) => {
        await isoPage.evaluate(`(() => {
          const el = document.getElementById("blank-ad");
          if (el) el.src = "about:blank";
        })()`);
        await isoPage.evaluate(`(() => {
          document.getElementById("blank-ad").src = "http://other.example/swapped-pw";
          document.getElementById("swap-echo").textContent = "hidden-oopif-secret";
        })()`);
        await isoPage.frameLocator("#blank-ad").locator("input").waitFor({ state: "attached" });
        return origAria(options);
      });
      try {
        await expect(snap()).rejects.toMatchObject({
          tag: "PreviewAutomationExecutionError",
          message: expect.stringContaining("The page changed while capturing its snapshot"),
        });
      } finally {
        pwSwapSpy.mockRestore();
      }
    } finally {
      await isolated.close();
    }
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
