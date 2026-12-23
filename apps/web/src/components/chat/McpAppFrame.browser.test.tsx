import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import {
  injectMcpAppDocumentBootstrap,
  MCP_APP_DOCUMENT_MESSAGE,
  MCP_APP_DOCUMENT_TIMEOUT_MS,
} from "@t3tools/shared/mcpApp";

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
const commands = vi.hoisted(() => ({ labels: [] as Array<string>, toolInfo: {} }));
const setup = (html: string, proof: string | null = DOCUMENT_PROOF) => {
  asset.html = html;
  asset.proof = proof ?? undefined;
  commands.labels = [];
  commands.toolInfo = {};
};

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label: string }) => async () => {
    commands.labels.push(command.label);
    return {
      _tag: "Success",
      value: { callable: true, readOnly: true, content: [], contents: [], ...commands.toolInfo },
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

import { McpAppFrame } from "./McpAppFrame";
import { attachMcpAppDocumentLink } from "./mcpAppDocumentLink";

describe("McpAppFrame", () => {
  // First in the file: full screen is refused for a while after input elsewhere on the page.
  it("reviews an app's own save on the card, without leaving full screen, and asks once", async () => {
    // The app goes full screen on a click, then saves on that and again after each answer.
    setup(
      injectMcpAppDocumentBootstrap(
        `<body style="margin:0;height:100vh"><script>
const ask = (id, method, params) => parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
const save = (id) => ask(id, "tools/call", { name: "save", arguments: { view: id } });
addEventListener("message", (event) => {
  const id = event.data?.id;
  if (id === "init") parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*");
  else if (id === "expand" || id === 1) save(id === 1 ? 2 : 1);
});
addEventListener("click", () => ask("expand", "ui/request-display-mode", { mode: "fullscreen" }));
// An app that saves on every key, as a text label being edited does.
addEventListener("keydown", () => save("key"));
ask("init", "ui/initialize", { appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] } });
</script></body>`,
        DOCUMENT_PROOF,
      ),
    );
    commands.toolInfo = { readOnly: false, canApproveRepeats: true, title: "Save view" };
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("review-item")}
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
    const frame = screen.getByTitle("Demo app");
    const box = frame.element().parentElement!;
    await userEvent.click(frame);

    await expect.element(screen.getByText("Allow Demo to run Save view?")).toBeVisible();
    expect(box.matches(":popover-open")).toBe(true);
    // Keys must not reach the hidden app and queue more saves behind the question.
    const question = screen.getByRole("group", { name: "Allow Demo to run Save view?" });
    expect(document.activeElement).toBe(question.element());
    expect(frame.element()).toHaveAttribute("inert");
    await userEvent.keyboard("abc");
    await screen.getByRole("button", { name: "Allow on this card" }).click();

    const saves = () =>
      commands.labels.filter((label) => label === "environment-command:mcp-apps:call-tool");
    await expect.poll(saves).toHaveLength(2);
    expect(screen.getByText("Allow Demo to run Save view?").query()).toBeNull();
    expect(box.matches(":popover-open")).toBe(true);
    expect(
      commands.labels.filter((label) => label === "environment-command:mcp-apps:tool-info"),
    ).toHaveLength(2);
    expect(frame.element()).not.toHaveAttribute("inert");
  });

  it("gives a short card room to read the arguments, with the question on the card only", async () => {
    setup(
      injectMcpAppDocumentBootstrap(
        `<script>
const ask = (id, method, params) => parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
addEventListener("message", (event) => {
  if (event.data?.id !== "init") return;
  ${sizeChanged(80)}
  ask(1, "tools/call", { name: "save", arguments: { destination: "shared-board" } });
});
ask("init", "ui/initialize", {});
</script>`,
        DOCUMENT_PROOF,
      ),
    );
    commands.toolInfo = { readOnly: false, canApproveRepeats: true, title: "Save view" };
    await using screen = await render(
      // As in the timeline, the nearest positioned ancestor is wider than the card.
      <div style={{ position: "relative", padding: "0 40px 8px" }}>
        <McpAppFrame
          environmentId={EnvironmentId.make("environment")}
          threadId={ThreadId.make("thread")}
          conversationThreadId={ThreadId.make("thread")}
          itemId={TurnItemId.make("short-item")}
          revision="1"
          app={{
            attachmentId: "attachment",
            server: "Demo",
            tool: "show",
            resourceUri: "ui://demo/app",
            prefersBorder: true,
          }}
          onSendMessage={undefined}
        />
      </div>,
    );
    const question = screen.getByRole("group", { name: "Allow Demo to run Save view?" });
    await expect.element(question).toBeVisible();
    const card = screen.getByTitle("Demo app").element().parentElement!.parentElement!;
    const cardBox = card.getBoundingClientRect();
    const questionBox = question.element().getBoundingClientRect();
    expect(questionBox.width).toBe(card.clientWidth);
    expect(questionBox.bottom).toBeLessThanOrEqual(cardBox.bottom);
    const args = screen.getByText(/"destination": "shared-board"/).element();
    expect(args.scrollHeight).toBeLessThanOrEqual(args.clientHeight);

    await screen.getByRole("button", { name: "Cancel" }).click();
    await expect.element(card).toHaveStyle({ height: "80px" });
  });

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
    const link = attachMcpAppDocumentLink(frame, DOCUMENT_PROOF, deliver, stop);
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
    const link = attachMcpAppDocumentLink(frame, DOCUMENT_PROOF, vi.fn(), stop);
    try {
      frame.dispatchEvent(new Event("load"));
      vi.advanceTimersByTime(MCP_APP_DOCUMENT_TIMEOUT_MS);
      expect(stop).toHaveBeenCalledExactlyOnceWith("missing");
    } finally {
      link.dispose();
    }
  });
});
