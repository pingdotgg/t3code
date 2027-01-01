import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { type ThreadWidgetChange, ThreadWidgetId } from "@t3tools/contracts/threadWidget";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import {
  injectMcpAppDocumentBootstrap,
  MCP_APP_DOCUMENT_MESSAGE,
  MCP_APP_DOCUMENT_TIMEOUT_MS,
} from "@t3tools/shared/mcpApp";

import { injectMcpAppHostApi } from "@t3tools/shared/mcpAppHostApi";

import "~/index.css";
import { fakeTimers, render } from "../../../test/render";

const DOCUMENT_PROOF = "document-proof";

const sizeChanged = (height: number) =>
  `parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: ${height} } }, "*");`;
const REPLACEMENT_URL = `data:text/html,${encodeURIComponent("<p>App documentation</p>")}`;
// Served as the server serves an app: the document bootstrap is its first script.
const NAVIGATING_APP_HTML = injectMcpAppDocumentBootstrap(
  `<script>
addEventListener("message", (event) => {
  if (event.data === "leave") location.href = ${JSON.stringify(REPLACEMENT_URL)};
  else if (event.data?.id === "init") ${sizeChanged(321)}
});
parent.postMessage({ jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} }, "*");
</script>`,
  DOCUMENT_PROOF,
);

// What an app asks its host for: a resource, a tool call and a model-context update.
const HOST_REQUESTS = `
const ask = (id, method, params) => parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
ask("init", "ui/initialize", {});
ask(1, "resources/read", { uri: "ui://demo/other" });
ask(2, "tools/call", { name: "list", arguments: {} });
ask(3, "ui/update-model-context", { content: [{ type: "text", text: "note" }] });
${sizeChanged(777)}`;

const asset = vi.hoisted(() => ({ html: "", proof: undefined as string | undefined }));
const commands = vi.hoisted(() => ({ labels: [] as Array<string> }));
const setup = (html: string, proof: string | null = DOCUMENT_PROOF) => {
  asset.html = html;
  asset.proof = proof ?? undefined;
  commands.labels = [];
};

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label: string }) => async () => {
    commands.labels.push(command.label);
    return {
      _tag: "Success",
      value: { callable: true, readOnly: true, content: [], contents: [] },
    };
  }) as never,
}));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () => ({
    _tag: "Success",
    url: `data:text/html,${encodeURIComponent(asset.html)}`,
    ...(asset.proof === undefined ? {} : { mcpAppDocumentProof: asset.proof }),
    expiresAt: Date.now() + 60 * 60_000,
  }),
}));

import { OwnerWindowContext } from "~/lib/ownerWindow";

import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { PortalContainerContext } from "../ui/portal-container";
import { McpAppFrame } from "./McpAppFrame";
import { attachMcpAppDocumentLink } from "./mcpAppDocumentLink";

describe("McpAppFrame", () => {
  it("stops the bridge when the app navigates away", async () => {
    setup(NAVIGATING_APP_HTML);
    const element = () => (
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />
    );
    await using screen = await render(element());
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    const row = frame.parentElement!.parentElement!;
    // The app resizes only after the host's answer reached it, so the bridge works both ways.
    await expect.element(row).toHaveStyle({ height: "321px", borderTopWidth: "0px" });

    // A tool update hands the row an equal app in a new object, which re-attaches the host.
    await screen.rerender(element());
    frame.contentWindow!.postMessage("leave", "*");
    await expect
      .element(screen.getByText("The Demo app left its page and was stopped"))
      .toBeInTheDocument();
    expect(row.style.height).toBe("321px");
  });

  it("gives an app T3's functions, and shared data and the icon only once it is pinned", async () => {
    setup(
      injectMcpAppDocumentBootstrap(
        injectMcpAppHostApi(`<script>
t3.setBadge(3);
t3.save({ jobs: { a: { stage: "Applied" } } });
t3.on("data", (data) => { if (data.jobs.a.stage === "Offer") t3.notify(data.jobs.b); });
t3.ready.then(() => { if (!t3.supports("save") && t3.supports("send") && t3.view === "chat") ${sizeChanged(403)} });
</script>`),
        DOCUMENT_PROOF,
      ),
    );
    const threadRef = {
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
    };
    const app = {
      attachmentId: "attachment",
      server: "Demo",
      tool: "show",
      resourceUri: "ui://demo/app",
    };
    const pin = {
      id: ThreadWidgetId.make("demo"),
      threadId: threadRef.threadId,
      name: "Demo",
      app,
      notifications: [],
      data: {},
      version: 1,
    };
    const change = vi.fn(async (_change: ThreadWidgetChange) => 2);
    let stored = pin;
    // The same object each time, as the compiled widget layer passes it.
    const widget = {
      view: "panel" as const,
      threadRef,
      pinId: pin.id,
      pin: () => stored,
      change,
      draft: () => true,
      live: () => undefined,
      open: () => undefined,
      close: () => undefined,
      onReady: () => undefined,
      onStop: () => undefined,
    };
    const frame = (current?: typeof pin) => (
      <McpAppFrame
        key={String(current !== undefined)}
        {...threadRef}
        conversationThreadId={threadRef.threadId}
        itemId={null}
        revision=""
        app={app}
        onSendMessage={undefined}
        {...(current
          ? { widget, widgetData: { data: current.data, version: current.version } }
          : {})}
      />
    );
    await using screen = await render(frame());
    const row = () =>
      screen.getByTitle("Demo app").element().parentElement!.parentElement as HTMLElement;
    await vi.waitFor(() => expect(row().style.height).toBe("403px"));
    expect(change).not.toHaveBeenCalled();

    await screen.rerender(frame(pin));
    await vi.waitFor(() =>
      expect(change.mock.calls.map(([edit]) => edit)).toEqual([
        { type: "set", badge: 3 },
        { type: "data", patch: { jobs: { a: { stage: "Applied" } } } },
      ]),
    );
    const data = { jobs: { a: { stage: "Offer" }, b: "Offer from Demo" } };
    stored = { ...pin, data, version: 3 };
    await screen.rerender(frame(stored));
    await vi.waitFor(() =>
      expect(change.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "notify",
        notification: { title: "Offer from Demo" },
      }),
    );
  });

  it.each([
    ["the main window", "a press elsewhere in T3", 60_000, "asks"],
    ["a thread pop-out", "a press elsewhere in T3", 120_000, "asks"],
    ["the main window", "a press in another app's frame", 180_000, "asks"],
    ["the main window", "a click in it beside another app's frame", 240_000, "sends"],
    ["the main window", "a click in it, then one in another app's frame", 300_000, "asks"],
  ])(
    "a pinned app in %s with the focus, after %s (%i ms later): %s",
    async (place, press, later, outcome) => {
      setup(
        injectMcpAppDocumentBootstrap(
          injectMcpAppHostApi(`<script>
const read = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data").get;
let port;
Object.defineProperty(MessageEvent.prototype, "data", {
  get() {
    if (this.target instanceof MessagePort) port = this.target;
    return read.call(this);
  },
});
addEventListener("message", ({ data }) => {
  if (data !== "go") return;
  setInterval(() => {
    port.postMessage({ input: true });
    window.focus();
    t3.send("Not from the user");
  }, 50);
});
t3.setBadge(1);
</script>`),
          DOCUMENT_PROOF,
        ),
      );
      const view =
        place === "a thread pop-out"
          ? window.open("about:blank", "", "popup,width=480,height=640")
          : window;
      if (view === null) throw new Error("expected pop-out window to open");
      using _popout = { [Symbol.dispose]: () => void (view !== window && view.close()) };
      const threadRef = {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
      };
      const send = vi.fn(async () => undefined);
      const change = vi.fn(async () => undefined);
      await using _screen = await render(
        createPortal(
          <OwnerWindowContext value={view}>
            <PortalContainerContext value={view.document.body}>
              <ConfirmDialogHost />
              <button type="button">Elsewhere</button>
              {press.includes("another app's frame") ? (
                <iframe title="Other app" sandbox="" />
              ) : null}
              <McpAppFrame
                {...threadRef}
                conversationThreadId={threadRef.threadId}
                itemId={null}
                revision=""
                app={{
                  attachmentId: "attachment",
                  server: "Demo",
                  tool: "show",
                  resourceUri: "ui://demo/app",
                }}
                widget={{
                  view: "panel",
                  threadRef,
                  pinId: "demo",
                  pin: () => undefined,
                  change,
                  draft: () => true,
                  live: () => undefined,
                  open: () => undefined,
                  close: () => undefined,
                  onReady: () => undefined,
                  onStop: () => undefined,
                }}
                onSendMessage={send}
              />
            </PortalContainerContext>
          </OwnerWindowContext>,
          view.document.body,
        ),
      );
      await vi.waitFor(() => expect(change).toHaveBeenCalledOnce());
      const frame = view.document.querySelector<HTMLIFrameElement>('iframe[title="Demo app"]')!;
      // Where the pointer rests says nothing about where the user typed.
      if (view === window) await userEvent.hover(frame);
      // Long after any other press, the previous case's included.
      const now = vi.spyOn(performance, "now").mockReturnValue(performance.now() + later);
      using _now = { [Symbol.dispose]: () => now.mockRestore() };
      Object.defineProperty(view.navigator, "userActivation", {
        configurable: true,
        value: { isActive: true, hasBeenActive: true },
      });
      using _activation = {
        [Symbol.dispose]: () => void Reflect.deleteProperty(view.navigator, "userActivation"),
      };
      if (press === "a press elsewhere in T3") {
        view.document
          .querySelector("button")!
          .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      }
      if (press.startsWith("a click in it")) await userEvent.click(frame);
      if (press.includes("then one")) {
        await userEvent.click(view.document.querySelector('iframe[title="Other app"]')!);
      }
      frame.contentWindow!.postMessage("go", "*");
      const question = () => view.document.querySelector('[role="alertdialog"]')?.textContent;
      if (outcome === "sends") {
        await vi.waitFor(() => expect(send).toHaveBeenCalled());
        expect(question()).toBeUndefined();
      } else {
        await vi.waitFor(() => expect(question()).toContain("Send this message from Demo?"));
        expect(send).not.toHaveBeenCalled();
      }
    },
  );

  it("reports an unsupported server before mounting the app", async () => {
    setup("<p>Saved app</p>", null);
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );

    await expect
      .element(
        screen.getByText(
          "The Demo app needs a newer T3 Code server on this environment. Update the server to use it.",
        ),
      )
      .toBeInTheDocument();
    expect(screen.getByTitle("Demo app").query()).toBeNull();
    expect(commands.labels).toEqual([]);
  });

  it("frames an app that requests a border without shrinking its height", async () => {
    setup(NAVIGATING_APP_HTML);
    const renderFrame = (prefersBorder: boolean) => (
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
          prefersBorder,
        }}
        onSendMessage={undefined}
      />
    );
    await using screen = await render(renderFrame(true));
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    const row = frame.parentElement!.parentElement!;
    await expect.element(row).toHaveStyle({ height: "321px", borderTopWidth: "1px" });
    expect(frame.clientHeight).toBe(321);

    await screen.rerender(renderFrame(false));
    await expect.element(row).toHaveStyle({ height: "321px", borderTopWidth: "0px" });
  });

  it("answers an app whose document carries the bootstrap", async () => {
    setup(injectMcpAppDocumentBootstrap(`<script>${HOST_REQUESTS}</script>`, DOCUMENT_PROOF));
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    await expect.element(frame.parentElement!.parentElement!).toHaveStyle({ height: "777px" });
    await vi.waitFor(() =>
      expect(commands.labels.toSorted()).toEqual([
        "environment-command:mcp-apps:call-tool",
        "environment-command:mcp-apps:read-resource",
        "environment-command:mcp-apps:tool-info",
        "environment-command:mcp-apps:update-model-context",
      ]),
    );
  });

  it("opens a same-environment thread link in T3 instead of a browser tab", async () => {
    const target = "https://app.t3.codes/threads/environment/other-thread";
    setup(
      injectMcpAppDocumentBootstrap(
        `<script>
addEventListener("message", (event) => {
  if (event.data === "tap") parent.postMessage({ jsonrpc: "2.0", id: "link", method: "ui/open-link", params: { url: ${JSON.stringify(target)} } }, "*");
  else if (event.data?.id === "init") ${sizeChanged(200)}
  else if (event.data?.id === "link") parent.postMessage({ answered: event.data }, "*");
});
parent.postMessage({ jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} }, "*");
</script>`,
        DOCUMENT_PROOF,
      ),
    );
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    await expect.element(frame.parentElement!.parentElement!).toHaveStyle({ height: "200px" });
    const answered = new Promise((resolve) =>
      addEventListener("message", (event) => event.data?.answered && resolve(event.data.answered)),
    );
    // A tap inside the app: the frame has focus and the page has user activation.
    frame.focus();
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: true, hasBeenActive: true },
    });
    try {
      frame.contentWindow!.postMessage("tap", "*");
      await answered;
      expect(open).not.toHaveBeenCalledWith(target, expect.anything(), expect.anything());
    } finally {
      Reflect.deleteProperty(navigator, "userActivation");
      open.mockRestore();
    }
  });

  it("refuses unreachable loopback links and reports open failures instead of resolving", async () => {
    setup(
      injectMcpAppDocumentBootstrap(
        `<script>
addEventListener("message", (event) => {
  if (typeof event.data?.tap === "string") {
    parent.postMessage({ jsonrpc: "2.0", id: event.data.id, method: "ui/open-link", params: { url: event.data.tap } }, "*");
  } else if (event.data?.id === "init") {
    ${sizeChanged(200)}
  } else if (event.data?.id) {
    parent.postMessage({ answered: event.data }, "*");
  }
});
parent.postMessage({ jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} }, "*");
</script>`,
        DOCUMENT_PROOF,
      ),
    );
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    await expect.element(frame.parentElement!.parentElement!).toHaveStyle({ height: "200px" });
    const tap = (id: string, url: string) =>
      new Promise<{ readonly result?: unknown; readonly error?: { readonly message?: string } }>(
        (resolve) => {
          const onMessage = (event: MessageEvent) => {
            if (event.data?.answered?.id !== id) return;
            removeEventListener("message", onMessage);
            resolve(event.data.answered);
          };
          addEventListener("message", onMessage);
          frame.contentWindow!.postMessage({ id, tap: url }, "*");
        },
      );
    frame.focus();
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: true, hasBeenActive: true },
    });
    try {
      const loopbackReply = await tap("loopback", "http://127.0.0.1:4978/#/f/123");
      expect(open).not.toHaveBeenCalled();
      expect(loopbackReply.error?.message).toContain("localhost:4978");

      const blockedReply = await tap("blocked", "https://example.com/docs");
      expect(open).toHaveBeenCalledWith("", "_blank");
      expect(blockedReply.error?.message).toBe("Unable to open link.");
    } finally {
      Reflect.deleteProperty(navigator, "userActivation");
      open.mockRestore();
    }
  });
});

describe("McpApp document link", () => {
  it("closes a port with the wrong document proof", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const channel = new MessageChannel();
    const close = vi.spyOn(channel.port1, "close");
    const stop = vi.fn();
    const deliver = vi.fn();
    const link = attachMcpAppDocumentLink(frame, DOCUMENT_PROOF, deliver, stop, vi.fn());
    try {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frame.contentWindow,
          data: { t3: MCP_APP_DOCUMENT_MESSAGE, proof: "other-document" },
          ports: [channel.port1],
        }),
      );
      expect(stop).toHaveBeenCalledExactlyOnceWith("missing");
      expect(close).toHaveBeenCalledOnce();
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      link.dispose();
      channel.port2.close();
      frame.remove();
    }
  });

  it("stops a loaded frame with no bootstrap", () => {
    using _timers = fakeTimers();
    const frame = document.createElement("iframe");
    const stop = vi.fn();
    const link = attachMcpAppDocumentLink(frame, DOCUMENT_PROOF, vi.fn(), stop, vi.fn());
    try {
      frame.dispatchEvent(new Event("load"));
      vi.advanceTimersByTime(MCP_APP_DOCUMENT_TIMEOUT_MS);
      expect(stop).toHaveBeenCalledExactlyOnceWith("missing");
    } finally {
      link.dispose();
    }
  });
});
