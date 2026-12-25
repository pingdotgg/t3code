import { PreviewAutomationEvaluateInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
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
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import { testChromiumLaunchOptions } from "./testChromium.testkit.ts";
import { SessionControl } from "./SessionControl.ts";

const decodeEvaluateInput = Schema.decodeUnknownSync(PreviewAutomationEvaluateInput);

describe("JPEG screenshot dimensions", () => {
  const encode = (bytes: number[]) => Buffer.from(bytes).toString("base64");
  const frame = [0xff, 0xd8, 0xff, 0xc0, 0, 7, 8, 0, 24, 0, 32];

  it("reads valid dimensions and rejects invalid or incomplete frames", () => {
    expect(ServerBrowserPage.jpegSize(encode(frame))).toEqual({ width: 32, height: 24 });
    for (const bytes of [
      [],
      [0xff, 0xd8, 0xff, 0xe1, 0, 20, 1],
      frame.slice(0, -1),
      [...frame.slice(0, 7), 0, 0, 0, 32],
      [...frame.slice(0, 9), 0, 0],
    ]) {
      expect(() => ServerBrowserPage.jpegSize(encode(bytes))).toThrow("Invalid JPEG screenshot.");
    }
  });
});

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

  it("keeps an accessibility tree that hit its own timeout", async () => {
    const timedOut = Object.assign(new Error("Timeout exceeded"), { name: "TimeoutError" });
    const captured = await stalledSnapshot({
      page: { ariaSnapshot: () => Promise.reject(timedOut) },
      advanceMs: 0,
    });
    expect(captured).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000 },
    });
    expect((captured as ServerBrowserPage.ServerBrowserOperationError).detail).toMatchObject({
      pendingStages: expect.arrayContaining(["accessibility tree"]),
    });
  });

  it("omits a timed-out stage after it succeeds on retry", async () => {
    let attempts = 0;
    const timedOut = Object.assign(new Error("Timeout exceeded"), { name: "TimeoutError" });
    expect(
      await stalledSnapshot({
        page: {
          evaluate: never,
          ariaSnapshot: async () => {
            if (attempts++ === 0) throw timedOut;
            return "";
          },
        },
        advanceMs: 10_000,
      }),
    ).toMatchObject({ detail: { timeoutMs: 10_000, pendingStages: ["page state"] } });
  });

  it.each(["elementHandle", "contentFrame"] as const)(
    "identifies stalled iframe %s lookup",
    async (stage) => {
      const main = {};
      const child = { evaluate: never, parentFrame: () => main };
      const captured = await stalledSnapshot({
        page: {
          mainFrame: () => main,
          frames: () => [main, child],
          context: () => ({
            newCDPSession: () =>
              Promise.reject(new Error("Only this preview tab's page can be attached")),
          }),
          ariaSnapshot: async () => "- iframe [ref=f1]:\n  - text: inside",
          locator: () => ({
            elementHandle:
              stage === "elementHandle" ? never : async () => ({ contentFrame: never }),
          }),
        },
        advanceMs: 10_000,
      });
      expect(captured).toMatchObject({
        detail: { timeoutMs: 10_000, pendingStages: expect.arrayContaining(["frames"]) },
      });
    },
  );

  it("reports a frame that didn't answer as the frame's own timeout", async () => {
    const main = {};
    // A desktop tab refuses frame sessions, so the frame is read in its own world.
    const child = { evaluate: never, parentFrame: () => main };
    const captured = await stalledSnapshot({
      page: {
        mainFrame: () => main,
        frames: () => [main, child],
        context: () => ({
          newCDPSession: () =>
            Promise.reject(new Error("Only this preview tab's page can be attached")),
        }),
        ariaSnapshot: async () => "- iframe [ref=f1]:\n  - text: inside",
        locator: () => ({
          elementHandle: async () => ({ contentFrame: async () => child, dispose: async () => {} }),
        }),
      },
      // Both attempts wait out the frame; neither reaches the capture deadline.
      advanceMs: 2_000,
    });
    expect(captured).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 1_000, pendingStages: ["frames"] },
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
    browser = await chromium.launch({ ...testChromiumLaunchOptions(), headless: true });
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

  it("does not report an empty interactiveElements list beside a tree full of controls", async () => {
    await page.setContent(
      `<a href="#signin">Sign in</a><button>Open menu</button><button>Dismiss local database notice</button>`,
    );
    const result = await takeSnapshot();
    expect(buttonLocator(result.accessibilityTree, "Open menu")).toBeDefined();
    expect(String(result.accessibilityTree)).toContain('link "Sign in"');
    const elements = (
      result as { readonly interactiveElements?: ReadonlyArray<{ readonly name: string }> }
    ).interactiveElements;
    if (elements !== undefined) {
      expect(elements.map((element) => element.name)).toEqual(
        expect.arrayContaining(["Sign in", "Open menu", "Dismiss local database notice"]),
      );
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

  it("tells a click target that matches nothing from one that never becomes clickable", async () => {
    await page.setContent(`<button hidden>hidden</button>`);
    const failure = (selector: string) =>
      ServerBrowserPage.click(page, { selector, timeoutMs: 500 }).then(
        () => expect.unreachable(),
        ServerBrowserPage.toOperationError,
      );

    const absent = await failure(".definitely-no-such-t3-target");
    expect(absent.tag).toBe("PreviewAutomationTimeoutError");
    expect(absent.message).toBe(
      "Click dispatch is unknown. Check the page before retrying. No elements matched after the timeout. Take a fresh snapshot and use its locator. Playwright was waiting for the locator to match.",
    );
    expect(absent.cause).toMatchObject({ name: "TimeoutError" });
    const hidden = await failure("button");
    expect(hidden.tag).toBe("PreviewAutomationTimeoutError");
    expect(hidden.message).toBe(
      "Click dispatch is unknown. Check the page before retrying. After the timeout, 1 element matched. Playwright last saw: element is not visible.",
    );
  });

  it("says why a hover timed out, without repeating page markup", async () => {
    await page.setContent(
      `<button style="position:absolute;left:0;top:0">private label</button>
       <div id="cover" style="position:absolute;inset:0"></div>`,
    );
    const failure = await ServerBrowserPage.hover(page, {
      selector: "button",
      timeoutMs: 500,
    }).then(() => expect.unreachable(), ServerBrowserPage.toOperationError);
    expect(failure.message).toBe(
      "After the timeout, 1 element matched. Playwright last saw: another element intercepts pointer events.",
    );
  });

  it("gives a late target only the click's remaining time, not a fresh timeout", async () => {
    await page.setContent(`<script>
      setTimeout(() => document.body.insertAdjacentHTML("beforeend",
        '<button id="save" disabled onclick="document.body.dataset.clicked = 1">Save</button>'), 1000);
      setTimeout(() => document.querySelector("#save").disabled = false, 2500);
    </script>`);
    await expect(
      ServerBrowserPage.click(page, { selector: "#save", timeoutMs: 2_000 }),
    ).rejects.toThrow();
    expect(await page.locator("body").getAttribute("data-clicked")).toBeNull();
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

  it("types after a click by coordinates into a shadow-root field and into a field inside an editable frame", async () => {
    await page.setContent(
      `<div id="host"></div><div contenteditable="true"><iframe srcdoc="<input id=inner>"></iframe></div><script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML = "<input id=field>";</script>`,
    );
    const field = page.locator("#host #field");
    const box = (await field.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await ServerBrowserPage.type(page, { text: "shadow" });
    expect(await field.inputValue()).toBe("shadow");

    const inner = page.frameLocator("iframe").locator("#inner");
    await inner.click();
    await ServerBrowserPage.type(page, { text: "frame" });
    expect(await inner.inputValue()).toBe("frame");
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

  it("masks dotted values in page text next to punctuation, with odd spaces, and at the cut", async () => {
    await page.setContent(`
      <input type="password" aria-label="PIN" value="123">
      <input type="password" aria-label="Phrase" value="open&nbsp;sesame">
      <p>PIN: 123. Code (123) id 1234</p>
      <p>open&nbsp;sesame</p>`);
    const text = (await takeSnapshot()).visibleText;
    expect(text).toContain("PIN: ••••••••. Code (••••••••) id 1234");
    expect(text).not.toMatch(/open|sesame/);
    await page.setContent(`
      <p>${"x".repeat(19_995)}long-secret</p>
      <input type="password" aria-label="Long" value="long-secret">`);
    const cut = (await takeSnapshot()).visibleText;
    expect(cut.length).toBe(20_000);
    expect(cut.slice(-8)).toBe("xxx•••••");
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

  it("redacts a data: link whose scheme a password value would mask", async () => {
    await page.setContent(`
      <input type="password" aria-label="Scheme" value="data">
      <a download href="data:text/plain,PAYLOAD">Key</a>`);
    const tree = String((await takeSnapshot()).accessibilityTree);
    expect(tree).toContain("/url: ••••••••:text/plain,…");
    expect(tree).not.toContain("PAYLOAD");
  });

  it("shows a data: page's own URL by media type only", async () => {
    await page.goto("data:text/html,<title>Key</title>PAYLOAD");
    expect((await takeSnapshot()).url).toBe("data:text/html,…");
  });

  it("rejects refs from another tab", async () => {
    await page.setContent("<button>same label</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "same label");
    const other = await context.newPage();
    await other.setContent("<button>same label</button>");
    await expect(ServerBrowserPage.click(other, { locator })).rejects.toThrow(/another tab/);
  });

  it("revokes refs after navigation even when labels are identical", async () => {
    await page.goto("data:text/html,<button>continue</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "continue");
    await page.goto("data:text/html,<button>continue</button><p>new document</p>");
    await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
  });

  it.each(["aria-ref=e1", " aria-ref=e1", "css=body >> aria-ref=e1"])(
    "does not allow native refs to bypass generation validation (%s)",
    async (locator) => {
      await page.setContent("<button>continue</button>");
      await takeSnapshot();
      await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
    },
  );

  it("preserves quoted attribute values containing ref engine text", async () => {
    await page.setContent(
      '<button data-example=" >> aria-ref=e1" onclick="this.textContent=\'saved\'">save</button>',
    );
    await ServerBrowserPage.click(page, { selector: 'button[data-example=" >> aria-ref=e1"]' });
    expect(await page.locator("button").textContent()).toBe("saved");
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

  it("returns object contents even when a legacy caller asks for a remote reference", async () => {
    const input = decodeEvaluateInput({
      expression: "({ answer: 42, nested: { ready: true } })",
      returnByValue: false,
    });
    const result = await ServerBrowserPage.evaluate(page, cdp, input, 5_000);
    expect(result).toEqual({ answer: 42, nested: { ready: true } });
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

  it("does not rerun an expression whose SyntaxError is thrown at runtime", async () => {
    const evaluation = ServerBrowserPage.evaluate(
      page,
      cdp,
      { expression: "window.runs = (window.runs ?? 0) + 1; new Function('await 0')" },
      5_000,
    );
    await expect(evaluation).rejects.toThrow("await is only valid");
    expect(await page.evaluate("window.runs")).toBe(1);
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

  it("returns the result of a top-level await expression that reloads the page", async () => {
    await page.route("http://preview.test/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Ready</title>" }),
    );
    await page.goto("http://preview.test/");
    const result = await ServerBrowserPage.evaluate(
      page,
      cdp,
      { expression: "await 0; location.reload(); ({ clicked: true })" },
      5_000,
    );
    expect(result).toEqual({ clicked: true });
  });
});

describe("server browser snapshot screenshot", () => {
  let browser: Browser;
  let context: BrowserContext;

  beforeAll(async () => {
    // ServerBrowserContexts launches with these, and the capture scale depends on them.
    browser = await chromium.launch({
      ...testChromiumLaunchOptions(),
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

  it("records the destination of a finite entrance animation without waiting on infinite ones", async () => {
    const page = await context.newPage();
    await page.setContent(`
      <style>
        body { margin: 0; background: #2563eb; }
        @keyframes enter { from { opacity: 0; } to { opacity: 1; } }
        @keyframes pulse { from { opacity: 0.5; } to { opacity: 1; } }
        button { animation: pulse 2s infinite; }
        #paused { animation: enter 2s paused; }
        #overlay { display: none; position: fixed; inset: 0; background: #ef4444; }
        #overlay.open { display: block; animation: enter 200ms both; }
      </style>
      <button onclick="document.querySelector('#overlay').classList.add('open')">Open</button>
      <div id="paused"></div>
      <div id="overlay"></div>
    `);
    await page.getByRole("button", { name: "Open" }).click();
    const frame = await ServerBrowserPage.captureFinalRecordingFrame(
      await context.newCDPSession(page),
      80,
    );
    expect(frame).toBeDefined();
    const pixel = (await page.evaluate(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(frame)}), char => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      return Array.from(context.getImageData(bitmap.width / 2, bitmap.height / 2, 1, 1).data);
    })()`)) as [number, number, number, number];
    expect(colorOf(pixel)).toBe("red");
  });

  it("shrinks the screenshot of an XML document, whose createElement makes no canvas", async () => {
    const page = await context.newPage();
    await page.goto("data:text/xml,<a/>");
    const { screenshot } = await ServerBrowserPage.snapshot({
      page,
      cdp: await context.newCDPSession(page),
      renderScale: 2,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });

    expect([screenshot.width, screenshot.height]).toEqual([1280, 800]);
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

  it("moves the mouse after dragstart, so pages that track a drag with mousemove see it", async () => {
    const browser = await chromium.launch({ ...testChromiumLaunchOptions(), headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <div style="display:flex;gap:40px">
          <div id="source" draggable="true" style="width:200px;height:120px">source</div>
          <div id="target" style="width:200px;height:120px">target</div>
        </div>
        <script>
          window.events = [];
          let dragging = false;
          source.addEventListener("dragstart", (event) => {
            event.preventDefault();
            dragging = true;
            events.push("dragstart");
          });
          addEventListener("mousemove", () => dragging && events.push("mousemove"));
          addEventListener("mouseup", () => events.push("mouseup"));
        </script>`);

      await ServerBrowserPage.drag(page, { source: "#source", target: "#target" });

      const events = (await page.evaluate("window.events")) as Array<string>;
      expect(events.slice(0, 2)).toEqual(["dragstart", "mousemove"]);
      expect(events.at(-1)).toBe("mouseup");
    } finally {
      await browser.close();
    }
  });
});

describe("server browser action timeout", () => {
  type StepOptions = { readonly timeout?: number };
  it.each([
    {
      action: "hover",
      act: (page: Page) => ServerBrowserPage.hover(page, { selector: "#a", timeoutMs: 9_000 }),
      last: ["#a.hover 1"],
    },
    {
      action: "drag",
      act: (page: Page) =>
        ServerBrowserPage.drag(page, { source: "#a", target: "#b", timeoutMs: 9_000 }),
      last: ["#a.dragTo 1", "#b.boundingBox 1"],
    },
  ])("gives the $action's steps one shared timeout", async ({ act, last }) => {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const steps: Array<string> = [];
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const page = {
      locator: (selector: string) => {
        const record = (step: string, options: StepOptions) =>
          steps.push(`${selector}.${step} ${options.timeout}`);
        return {
          // Each step that finds the target takes 5 of the 9 seconds.
          scrollIntoViewIfNeeded: async (options: StepOptions) => {
            record("scrollIntoViewIfNeeded", options);
            now += 5_000;
          },
          boundingBox: async (options: StepOptions) => {
            record("boundingBox", options);
            now += 5_000;
            return box;
          },
          hover: async (options: StepOptions) => record("hover", options),
          dragTo: async (_target: unknown, options: StepOptions) => record("dragTo", options),
        };
      },
    } as unknown as Page;

    await act(page);

    expect(steps).toEqual(["#a.scrollIntoViewIfNeeded 9000", "#a.boundingBox 4000", ...last]);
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

  it("retries a replaced target only within the action's timeout", async () => {
    vi.useFakeTimers();
    try {
      const timeouts: Array<number | undefined> = [];
      const clicks: Array<unknown> = [];
      const detached = new Error(
        "locator.scrollIntoViewIfNeeded: Element is not attached to the DOM",
      );
      const page = {
        locator: () => ({
          scrollIntoViewIfNeeded: async (options?: { timeout?: number }) => {
            timeouts.push(options?.timeout);
            vi.advanceTimersByTime(60);
            throw detached;
          },
          click: async (options: unknown) => {
            clicks.push(options);
          },
        }),
      } as unknown as Page;

      await expect(
        ServerBrowserPage.click(page, { selector: "#save", timeoutMs: 100 }),
      ).rejects.toBe(detached);
      expect(timeouts).toEqual([100, 40]);
      expect(clicks).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser evaluate", () => {
  it("does not retry a parse error that arrives after the timeout", async () => {
    vi.useFakeTimers();
    try {
      const classic = Promise.withResolvers<unknown>();
      const send = vi.fn((method: string) =>
        method === "Runtime.evaluate" ? classic.promise : Promise.resolve({}),
      );
      const cdp = { send } as unknown as CDPSession;
      const evaluation = ServerBrowserPage.evaluate(
        new NodeEvents.EventEmitter() as unknown as Page,
        cdp,
        { expression: "await 0; 1" },
        10,
      );
      const rejected = expect(evaluation).rejects.toMatchObject({
        tag: "PreviewAutomationTimeoutError",
      });
      await vi.advanceTimersByTimeAsync(10);
      await rejected;
      classic.resolve({
        result: { type: "object" },
        exceptionDetails: {
          text: "Uncaught",
          scriptId: "4",
          exception: { type: "object", className: "SyntaxError" },
        },
      });
      await classic.promise;
      expect(send.mock.calls.map(([method]) => method)).toEqual([
        "Runtime.evaluate",
        "Runtime.terminateExecution",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser type", () => {
  // As on a desktop tab whose Playwright utility world never answers.
  const makeFieldHandle = () => {
    const guard = {
      evaluate: async (
        fn: (g: {
          readonly lost: Promise<void>;
          readonly ready: () => boolean;
          readonly stop: () => boolean;
        }) => unknown,
      ) =>
        fn({
          lost: new Promise<void>(() => {}),
          ready: () => true,
          stop: () => false,
        }),
      [Symbol.asyncDispose]: async () => {},
    };
    return {
      asElement: () => ({ fill: vi.fn(async () => {}) }),
      evaluateHandle: async () => guard,
      [Symbol.asyncDispose]: async () => {},
    };
  };
  const stalledPage = (focusAnswer: () => Promise<unknown>, typed: string[]) =>
    ({
      locator: () => ({ last: () => ({ count: () => new Promise<number>(() => {}) }) }),
      frames: () => [{}],
      evaluateHandle: async () => {
        const result = await focusAnswer();
        return result
          ? makeFieldHandle()
          : { asElement: () => null, [Symbol.asyncDispose]: async () => {} };
      },
      keyboard: { type: async (text: string) => void typed.push(text) },
    }) as unknown as Page;

  it("types into the focused field when Playwright's utility world never answers", async () => {
    vi.useFakeTimers();
    try {
      const typed: string[] = [];
      let outcome: unknown = "pending";
      const page = stalledPage(async () => true, typed);
      void ServerBrowserPage.type(page, { text: "hello", timeoutMs: 300 }).then(
        () => (outcome = "typed"),
        (error: unknown) => (outcome = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(outcome).toBe("typed");
      expect(typed.join("")).toBe("hello");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at its timeout without typing when the page never answers", async () => {
    vi.useFakeTimers();
    try {
      const typed: string[] = [];
      let outcome: unknown = "pending";
      const page = stalledPage(() => new Promise(() => {}), typed);
      void ServerBrowserPage.type(page, { text: "hello", timeoutMs: 300 }).then(
        () => (outcome = "typed"),
        (error: unknown) => (outcome = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { timeoutMs: 300 },
      });
      expect(typed).toEqual([]);

      // A target whose element is found but whose page then stops answering.
      const fill = vi.fn(async () => {});
      const hung = {
        locator: () => ({ evaluateHandle: () => new Promise(() => {}), fill }),
        frames: () => [{}],
        keyboard: { type: async (text: string) => void typed.push(text) },
      } as unknown as Page;
      void ServerBrowserPage.type(hung, {
        locator: "#field",
        text: "hello",
        clear: true,
        timeoutMs: 300,
      }).then(
        () => (outcome = "typed"),
        (error: unknown) => (outcome = error),
      );
      outcome = "pending";
      await vi.advanceTimersByTimeAsync(300);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { timeoutMs: 300 },
      });
      expect(fill).not.toHaveBeenCalled();
      expect(typed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser unresponsive script", () => {
  it("leaves a page that answers alone", async () => {
    const send = vi.fn(async (_method: string) => ({}));
    await ServerBrowserPage.stopUnresponsiveScript({ send } as unknown as CDPSession);
    expect(send.mock.calls.map(([method]) => method)).toEqual(["Runtime.evaluate"]);
  });
});

describe("server browser wait", () => {
  it("ends at its timeout when a check never answers", async () => {
    // As on a desktop tab whose Playwright utility world never answers.
    const page = {
      locator: () => ({ count: () => new Promise<number>(() => {}) }),
    } as unknown as Page;
    vi.useFakeTimers();
    try {
      let failure: unknown;
      void ServerBrowserPage.waitFor(page, { selector: "button", timeoutMs: 300 }).catch(
        (error: unknown) => (failure = error),
      );
      await vi.advanceTimersByTimeAsync(300);
      expect(failure).toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server browser net errors", () => {
  it.each([
    ["net::ERR_CONNECTION_REFUSED", "ERR_CONNECTION_REFUSED", -102],
    [
      "page.goto: net::ERR_HTTP2_PROTOCOL_ERROR at https://localhost:5173/",
      "ERR_HTTP2_PROTOCOL_ERROR",
      -2,
    ],
    ["net::ERR_TLS13_DOWNGRADE_DETECTED", "ERR_TLS13_DOWNGRADE_DETECTED", -2],
  ])("reads the whole error name from %j", (errorText, description, code) => {
    expect(ServerBrowserPage.parseNetError(errorText)).toEqual({ description, code });
  });
});

describe("server browser recording encoder", () => {
  it("keeps the chunks under the attachment limit when a recording outgrows it", async () => {
    const browser = await chromium.launch({ ...testChromiumLaunchOptions(), headless: true });
    try {
      const page = await browser.newPage();
      await page.evaluate(() => {
        type Handler = ((event: { data: { size: number } }) => void) | null;
        class StubRecorder {
          static isTypeSupported = () => true;
          state = "inactive";
          mimeType = "video/webm";
          onstart: (() => void) | null = null;
          onstop: (() => void) | null = null;
          ondataavailable: Handler = null;
          readonly stream: unknown;
          constructor(stream: unknown) {
            this.stream = stream;
            (globalThis as unknown as { stub: StubRecorder }).stub = this;
          }
          start() {
            this.state = "recording";
            queueMicrotask(() => this.onstart?.());
          }
          stop() {
            this.state = "inactive";
            this.ondataavailable?.({ data: { size: 1 } });
            queueMicrotask(() => this.onstop?.());
          }
        }
        (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = StubRecorder;
      });
      await page.evaluate(ServerBrowserPage.recordingEncoderScript(30));
      await page.evaluate(`(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 8;
        canvas.height = 8;
        return __t3Recorder.frame(canvas.toDataURL("image/jpeg").split(",")[1], 8);
      })()`);

      const result = await page.evaluate(async () => {
        const MiB = 1024 * 1024;
        const { stub, __t3Recorder } = globalThis as unknown as {
          stub: { ondataavailable: (event: { data: { size: number } }) => void };
          __t3Recorder: { stop: () => Promise<unknown> };
        };
        for (const size of [20 * MiB, 20 * MiB, 20 * MiB]) stub.ondataavailable({ data: { size } });
        return __t3Recorder.stop();
      });

      expect(result).toEqual({ mimeType: "video/webm", count: 2, bytes: 40 * 1024 * 1024 });
    } finally {
      await browser.close();
    }
  });
});
