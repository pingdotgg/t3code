import {
  GuestShareId,
  MessageId,
  RunId,
  TurnItemId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import {
  GUEST_COMMAND_OUTPUT_ROUTE,
  GUEST_HISTORY_ROUTE,
  GUEST_RENDER_ROUTE,
  GUEST_ITEM_ROUTE,
  GUEST_SKILLS_ROUTE,
} from "@t3tools/contracts/guestShare";
import { GuestStreamEvent, type GuestShareView } from "@t3tools/contracts/guestStream";
import {
  OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent, page } from "vite-plus/test/browser";
import "~/index.css";
import { isMacPlatform } from "~/lib/utils";
import { act, render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { GuestPage } from "./GuestPage";

const SHARE_ID = "share-1";
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)));
const encodeTurnItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const encodeHistoryPage = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage)),
);

const fixture = makeThreadProjectionFixture();
const threadId = fixture.thread.id;
const started = DateTime.makeUnsafe("2026-10-23T10:00:00.000Z");
const finished = DateTime.makeUnsafe("2026-10-23T10:00:05.000Z");

const run = (id: string, ordinal: number, status: OrchestrationV2Run["status"]) =>
  ({
    id: RunId.make(id),
    threadId,
    ordinal,
    providerInstanceId: fixture.thread.providerInstanceId,
    modelSelection: fixture.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`user-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: started,
    startedAt: started,
    completedAt: status === "running" ? null : finished,
    checkpointId: null,
    contextHandoffId: null,
  }) satisfies OrchestrationV2Run;

const itemBase = (id: string, ordinal: number, runId = "run-1") => ({
  id: TurnItemId.make(id),
  threadId,
  runId: RunId.make(runId),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: started,
  completedAt: finished,
  updatedAt: finished,
});

const reply = (id: string, ordinal: number, text: string, runId?: string) =>
  ({
    ...itemBase(id, ordinal, runId),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming: false,
  }) satisfies OrchestrationV2TurnItem;

const userMessage = (id: string, runId?: string) =>
  ({
    ...itemBase(id, 0, runId),
    type: "user_message",
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(id),
    inputIntent: "turn_start",
    text: "Run the checks",
    attachments: [],
  }) satisfies OrchestrationV2TurnItem;

const items: ReadonlyArray<OrchestrationV2TurnItem> = [
  userMessage("user"),
  // As the owner's stream sends it: the output loads when the row expands.
  {
    ...itemBase("command", 1),
    type: "command_execution",
    input: "vp run check:changed",
    outputOmitted: true,
    exitCode: 0,
  },
  {
    ...itemBase("visual", 2),
    type: "dynamic_tool",
    toolName: "mcp__t3-code__html_render",
    input: null,
    output: { htmlRender: { attachmentId: "thread-a-1", title: "Chart", height: 200 } },
  },
  reply("reply", 3, "All checks pass."),
  // T3 Code sends this itself when a usage limit resets.
  {
    ...itemBase("resume", 4),
    type: "user_message",
    createdBy: "agent",
    creationSource: "server",
    messageId: MessageId.make("resume"),
    inputIntent: "turn_start",
    text: "Continue where you left off.",
    attachments: [],
  },
  {
    ...itemBase("secret", 5),
    status: "waiting",
    completedAt: null,
    type: "secret_request",
    label: "Stripe test key",
    reason: "",
    secretStatus: "pending",
  },
];

const view: GuestShareView = {
  shareId: GuestShareId.make(SHARE_ID),
  title: "Fix login",
  guestName: "Sam",
  expiresAt: null,
  messages: [],
  model: { driver: ProviderDriverKind.make("codex"), name: "GPT-5.4", shortName: "5.4" },
};

/** The stream's opening, as the server sends it: the share, then the owner's snapshot. */
const opening = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  historyCursor?: string,
  share = view,
  projection = fixture,
): ReadonlyArray<GuestStreamEvent> => [
  { type: "view", view: share },
  {
    type: "thread",
    item: {
      kind: "snapshot",
      snapshotSequence: 1,
      ...(historyCursor === undefined ? {} : { historyCursor, hasMoreHistory: true }),
      projection: {
        ...projection,
        runs,
        turnItems,
        visibleTurnItems: turnItems.map((item, position) => ({
          position,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
      },
    },
  },
];

const finalOutput = JSON.stringify({
  kind: "replace",
  text: "4 files checked\n",
  truncated: false,
  running: false,
});

/**
 * Delivers the opening as soon as the page subscribes, or a command's final output. `sources`
 * collects the streams, so a test can send more events.
 */
function fakeEventSource(
  events: ReadonlyArray<GuestStreamEvent>,
  sources: Array<EventTarget> = [],
) {
  return class extends EventTarget {
    static readonly CLOSED = 2;
    readyState = 1;
    constructor(readonly url: string) {
      super();
      sources.push(this);
      const frames = url.startsWith(GUEST_COMMAND_OUTPUT_ROUTE)
        ? [finalOutput]
        : events.map((event) => encodeEvent(event));
      queueMicrotask(() => {
        for (const data of frames) this.dispatchEvent(new MessageEvent("message", { data }));
      });
    }
    close() {
      this.readyState = 2;
    }
  };
}

function visit(path: string): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", path);
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

const full: GuestShareView = {
  ...view,
  permission: "full",
  providers: [
    {
      instanceId: fixture.thread.providerInstanceId,
      driver: ProviderDriverKind.make("codex"),
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          capabilities: {
            optionDescriptors: [
              { id: "fast", type: "boolean", label: "Fast mode", currentValue: false },
            ],
          },
        },
        { slug: "next", name: "Next model", capabilities: null },
      ],
    },
  ],
  maxRuntimeMode: "auto",
};

const pendingRequest = {
  id: RuntimeRequestId.make("request-1"),
  nodeId: NodeId.make("node"),
  providerTurnId: null,
  nativeRequestRef: null,
  status: "pending",
  createdAt: started,
  resolvedAt: null,
} as const;

describe("GuestPage", () => {
  it("shows the shared thread in the real timeline without opening an environment connection", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using _session = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource(opening([run("run-1", 1, "completed")], items)) as never);
    using socket = vi.spyOn(window, "WebSocket");
    const container = document.createElement("div");
    container.style.cssText = "height: 900px; width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(<GuestPage />, { container });

    await expect.element(screen.getByText("All checks pass.")).toBeVisible();
    // Screen readers name who wrote each message: the owner, the agent, then T3 Code itself.
    await expect.element(screen.getByText("Continue where you left off.")).toBeInTheDocument();
    expect(
      screen
        .getByRole("heading", { level: 3 })
        .elements()
        .map((heading) => heading.textContent),
    ).toEqual(["Owner", "T3 Code", "T3 Code"]);
    // A finished turn folds its work, as it does for the owner; the command is inside.
    await userEvent.click(screen.getByRole("button", { name: /Worked for/ }));
    await expect.element(screen.getByText("vp run check:changed")).toBeVisible();
    // Expanding the command shows its output, read through the guest route.
    await userEvent.click(screen.getByText("vp run check:changed"));
    await expect.element(screen.getByText("4 files checked")).toBeVisible();
    await expect
      .element(screen.getByTitle("Chart"))
      .toHaveAttribute(
        "src",
        expect.stringContaining(`${GUEST_RENDER_ROUTE}?share=${SHARE_ID}&item=visual`),
      );
    await expect.element(screen.getByText("The owner approves each message")).toBeVisible();
    await expect.element(screen.getByText(/Expired|[mh] left/)).not.toBeInTheDocument();
    expect(screen.container.querySelector('[aria-label="Fork from this response"]')).toBeNull();
    await expect
      .element(screen.getByText("Stripe test key · Waiting for an answer in the original thread"))
      .toBeVisible();
    expect(socket).not.toHaveBeenCalled();
    // The composer names the thread's model, as the owner's does, with nothing to pick.
    await expect.element(screen.getByLabelText("Model: GPT-5.4")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Skills" })).not.toBeInTheDocument();
  });

  it("shows the live thread without a composer for a view-only link", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using _session = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    using _stream = vi.spyOn(window, "EventSource").mockImplementation(
      fakeEventSource(
        opening([run("run-1", 1, "completed")], items, undefined, {
          ...view,
          permission: "view",
        }),
      ) as never,
    );
    await using screen = await render(<GuestPage />);
    await expect.element(screen.getByText("View only")).toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
    await expect.element(screen.getByLabelText("Files to attach")).not.toBeInTheDocument();
  });

  it("completes host skills for a trusted guest and sends the same mentions as the owner", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using fetchSpy = vi
      .spyOn(window, "fetch")
      .mockImplementation(async (url) =>
        url === `${GUEST_SKILLS_ROUTE}?share=${SHARE_ID}`
          ? Response.json([{ name: "arena" }, { name: "poteto-mode" }])
          : new Response(null, { status: 204 }),
      );
    using _stream = vi.spyOn(window, "EventSource").mockImplementation(
      fakeEventSource(
        opening([run("run-1", 1, "completed")], items, undefined, {
          ...view,
          permission: "trusted",
        }),
      ) as never,
    );
    await using screen = await render(<GuestPage />);
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.click(screen.getByRole("button", { name: "Skills" }));
    await expect.element(screen.getByText("poteto-mode")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await expect.element(composer).toHaveValue("$poteto-mode ");
    await userEvent.keyboard("compare /ar{Escape}");
    await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
    await userEvent.keyboard("e");
    await expect.element(screen.getByRole("option", { name: /arena/ })).toBeVisible();
    await userEvent.click(screen.getByRole("option", { name: /arena/ }));
    await expect.element(composer).toHaveValue("$poteto-mode compare $arena ");
    const sends = () =>
      fetchSpy.mock.calls.filter(([url]) => url === `/api/guest/messages?share=${SHARE_ID}`);
    expect(sends()).toHaveLength(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(composer).toHaveValue("");
    const body = sends()[0]?.[1]?.body;
    expect(body instanceof FormData && Object.fromEntries(body)).toEqual({
      shareId: SHARE_ID,
      text: "$poteto-mode compare $arena",
    });
  });

  it("refreshes open skill suggestions when the shared thread switches provider instances", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    const sources: EventTarget[] = [];
    let skill = "original";
    using _fetch = vi
      .spyOn(window, "fetch")
      .mockImplementation(async (url) =>
        url === `${GUEST_SKILLS_ROUTE}?share=${SHARE_ID}`
          ? Response.json([{ name: skill }])
          : new Response(null, { status: 204 }),
      );
    const snapshotFor = (id: string) => {
      const instanceId = ProviderInstanceId.make(id);
      return opening([], [], undefined, full, {
        ...fixture,
        thread: {
          ...fixture.thread,
          providerInstanceId: instanceId,
          modelSelection: { ...fixture.thread.modelSelection, instanceId },
        },
      });
    };
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource(snapshotFor("first-codex"), sources) as never);
    await using screen = await render(<GuestPage />);
    await userEvent.click(screen.getByRole("button", { name: "Skills" }));
    await expect.element(screen.getByRole("option", { name: /original/ })).toBeVisible();
    skill = "replacement";
    const switched = snapshotFor("second-codex");
    await act(() => {
      sources[0]!.dispatchEvent(new MessageEvent("message", { data: encodeEvent(switched[1]!) }));
    });
    await expect.element(screen.getByRole("option", { name: /replacement/ })).toBeVisible();
    await expect.element(screen.getByRole("option", { name: /original/ })).not.toBeInTheDocument();
  });

  it("sends attached files with the message, as form data", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using fetchSpy = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource(opening([run("run-1", 1, "completed")], items)) as never);
    await using screen = await render(<GuestPage />);

    await expect.element(screen.getByLabelText("Attach files")).toBeVisible();
    const notes = new File(["hello"], "notes.txt", { type: "text/plain" });
    await userEvent.upload(screen.getByLabelText("Files to attach"), notes);
    await expect.element(screen.getByText("notes.txt")).toBeVisible();
    const composer = screen.getByRole("textbox");
    const text = "x".repeat(4_001);
    await userEvent.fill(composer, text);
    const clipboardData = new DataTransfer();
    const paste = "y".repeat(32 * 1024);
    clipboardData.setData("text/plain", paste);
    const pasteText = () =>
      composer
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
    await act(() => {
      const mac = isMacPlatform(navigator.platform);
      composer.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "V",
          shiftKey: true,
          ctrlKey: !mac,
          metaKey: mac,
          bubbles: true,
        }),
      );
      expect(pasteText()).toBe(true);
      expect(pasteText()).toBe(false);
    });
    await expect.element(screen.getByText("pasted-text.txt")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        `/api/guest/messages?share=${SHARE_ID}`,
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const body = fetchSpy.mock.calls.find(
      ([url]) => url === `/api/guest/messages?share=${SHARE_ID}`,
    )?.[1]?.body;
    expect(body).toBeInstanceOf(FormData);
    const form = body as FormData;
    expect(form.get("shareId")).toBe(SHARE_ID);
    expect(form.get("text")).toBe(text);
    expect(form.has("dispatchMode")).toBe(false);
    expect(await (form.getAll("file")[1] as File).text()).toBe(paste);
    expect((form.get("file") as File).name).toBe("notes.txt");
    // Sent files leave the composer.
    await expect.element(screen.getByText("notes.txt")).not.toBeInTheDocument();
  });

  it("keeps the same text retyped while the send is pending", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    const post = Promise.withResolvers<Response>();
    using fetchSpy = vi
      .spyOn(window, "fetch")
      .mockImplementation((url) =>
        url === `/api/guest/messages?share=${SHARE_ID}`
          ? post.promise
          : Promise.resolve(new Response(null, { status: 204 })),
      );
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource(opening([run("run-1", 1, "completed")], items)) as never);
    await using screen = await render(<GuestPage />);

    const composer = screen.getByRole("textbox");
    await userEvent.fill(composer, "Same text");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        `/api/guest/messages?share=${SHARE_ID}`,
        expect.objectContaining({ method: "POST" }),
      ),
    );
    await userEvent.clear(composer);
    await userEvent.fill(composer, "Same text");

    await act(() => post.resolve(new Response(null, { status: 204 })));
    await expect.element(composer).toHaveValue("Same text");
  });

  it("checks the attributed prompt before submitting for approval and still shows legacy expiry", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using fetchSpy = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(
        fakeEventSource(
          opening([], [], undefined, { ...view, expiresAt: "2000-01-01T00:00:00.000Z" }),
        ) as never,
      );
    await using screen = await render(<GuestPage />);
    await expect.element(screen.getByText("Expired")).toBeVisible();
    await userEvent.fill(screen.getByRole("textbox"), "x".repeat(120_000));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Prompt is 44 characters over the 120,000-character limit. Shorten or split it before sending.",
      );
    expect(fetchSpy).not.toHaveBeenCalledWith(
      `/api/guest/messages?share=${SHARE_ID}`,
      expect.anything(),
    );
  });

  it("opens a recorded file diff through the full-access guest item route", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    const change = {
      ...itemBase("edit", 1, "edit-run"),
      type: "file_change",
      fileName: "config.txt",
      additions: 1,
      deletions: 1,
    } satisfies OrchestrationV2TurnItem;
    const detail = encodeTurnItem({
      item: { ...change, oldStr: "previous\n", newStr: "replacement\n" },
    });
    using _fetch = vi
      .spyOn(window, "fetch")
      .mockImplementation(async (url) =>
        url === `${GUEST_ITEM_ROUTE}?share=${SHARE_ID}&item=edit`
          ? Response.json(detail)
          : new Response(null, { status: 204 }),
      );
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(
        fakeEventSource(
          opening(
            [run("edit-run", 1, "completed")],
            [userMessage("edit-prompt", "edit-run"), change, reply("end", 2, "Done", "edit-run")],
            undefined,
            full,
          ),
        ) as never,
      );
    using socket = vi.spyOn(window, "WebSocket");
    await using screen = await render(<GuestPage />);
    await userEvent.click(screen.getByRole("button", { name: /Worked for/ }));
    await userEvent.click(screen.getByRole("button", { name: "Changed 1 file" }));
    await userEvent.click(screen.getByRole("button", { name: "Open diff" }));
    await expect.element(page.getByRole("dialog", { name: "Diff" })).toBeVisible();
    await expect.element(page.getByText("replacement", { exact: true })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(socket).not.toHaveBeenCalled();
  });

  it("operates only through guest routes and keeps the stream after a rejected action", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    const actions: unknown[] = [];
    const messages: FormData[] = [];
    const stop = Promise.withResolvers<Response>();
    using _fetch = vi.spyOn(window, "fetch").mockImplementation(async (url, init) => {
      if (url === `/api/guest/action?share=${SHARE_ID}` && typeof init?.body === "string") {
        const action: { type: string } = JSON.parse(init.body);
        actions.push(action);
        if (action.type === "run.interrupt") return stop.promise;
        if (actions.length === 1)
          return Response.json({ message: "Already answered" }, { status: 409 });
      }
      if (init?.body instanceof FormData) messages.push(init.body);
      return new Response(null, { status: 204 });
    });
    const queue = run("queued", 2, "queued");
    const projection: OrchestrationV2ThreadProjection = {
      ...fixture,
      thread: { ...fixture.thread, runtimeMode: "approval-required" },
      runtimeRequests: [
        {
          ...pendingRequest,
          kind: "command",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session"),
          },
        },
      ],
      messages: [
        {
          id: queue.userMessageId,
          threadId,
          runId: queue.id,
          nodeId: null,
          role: "user",
          createdBy: "user",
          creationSource: "web",
          text: "Owner's queued request",
          attachments: [],
          streaming: false,
          createdAt: started,
          updatedAt: started,
        },
      ],
    };
    const events = opening(
      [run("run-1", 1, "running"), queue],
      [
        {
          ...itemBase("approval", 0),
          type: "approval_request",
          requestId: pendingRequest.id,
          requestKind: "command",
          prompt: "Run checks?",
        },
      ],
      undefined,
      full,
      projection,
    );
    const sources: EventTarget[] = [];
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource(events, sources) as never);
    using socket = vi.spyOn(window, "WebSocket");
    await using screen = await render(<GuestPage />);
    const button = (name: string) => screen.getByRole("button", { name, exact: true });
    await expect.element(screen.getByText("Full access")).toBeVisible();
    await expect
      .element(screen.getByText("The owner approves each message"))
      .not.toBeInTheDocument();
    await userEvent.click(button("Approve"));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Already answered");
    expect(sources[0]).toMatchObject({ readyState: 1 });
    await expect.element(screen.getByText("Owner's queued request")).toBeVisible();
    await expect.element(button("Edit")).not.toBeInTheDocument();
    await userEvent.click(button("Steer"));
    await userEvent.click(button("Cancel"));
    await userEvent.click(button("Stop"));
    await expect.element(button("Stop")).toBeDisabled();
    await act(() => stop.resolve(new Response(null, { status: 204 })));
    await expect.element(button("Stop")).toBeEnabled();
    await userEvent.click(button("Model: GPT-5.4"));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Next model" }));
    await userEvent.click(button("Model options"));
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Fast mode" }));
    await userEvent.click(button("Permissions: Supervised"));
    await expect
      .element(page.getByRole("menuitemradio", { name: /Full access/ }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.click(page.getByRole("menuitemradio", { name: /Auto-accept edits/ }));
    await userEvent.click(button("Plan mode"));
    expect(actions).toEqual([
      {
        shareId: SHARE_ID,
        type: "approval.respond",
        requestId: pendingRequest.id,
        decision: "accept",
      },
      { shareId: SHARE_ID, type: "queued_run.steer", queuedRunId: queue.id, targetRunId: "run-1" },
      { shareId: SHARE_ID, type: "queued_run.cancel", runId: queue.id },
      { shareId: SHARE_ID, type: "run.interrupt", runId: "run-1", holdQueue: true },
      {
        shareId: SHARE_ID,
        type: "thread.model_selection.set",
        modelSelection: { instanceId: "codex", model: "next" },
      },
      {
        shareId: SHARE_ID,
        type: "thread.model_selection.set",
        modelSelection: {
          ...fixture.thread.modelSelection,
          options: [{ id: "fast", value: true }],
        },
      },
      { shareId: SHARE_ID, type: "thread.runtime_mode.set", runtimeMode: "auto-accept-edits" },
      { shareId: SHARE_ID, type: "thread.interaction_mode.set", interactionMode: "plan" },
    ]);
    const composer = screen.getByRole("textbox");
    await userEvent.fill(composer, "Later");
    await userEvent.click(button("Queue"));
    await expect.element(composer).toHaveValue("");
    expect(Object.fromEntries(messages[0]!)).toEqual({
      text: "Later",
      shareId: SHARE_ID,
      modelSelection: JSON.stringify(fixture.thread.modelSelection),
      dispatchMode: "queue_after_active",
      explicitQueue: "true",
    });
    await userEvent.fill(composer, "Now");
    await userEvent.click(button("Send"));
    await expect.element(composer).toHaveValue("");
    expect(Object.fromEntries(messages[1]!)).toEqual({
      text: "Now",
      shareId: SHARE_ID,
      modelSelection: JSON.stringify(fixture.thread.modelSelection),
      dispatchMode: "start_immediately",
      deliveryIntent: "auto",
    });
    expect(socket).not.toHaveBeenCalled();
  });

  it("answers or dismisses the current guest question without losing the message draft", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    const actions: unknown[] = [];
    using _fetch = vi.spyOn(window, "fetch").mockImplementation(async (url, init) => {
      if (url === `/api/guest/action?share=${SHARE_ID}` && typeof init?.body === "string")
        actions.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    });
    const sources: EventTarget[] = [];
    const initial = opening([], [], undefined, full);
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource(initial, sources) as never);
    await using screen = await render(<GuestPage />);
    const composer = screen.getByRole("textbox", { name: "Message" });
    await userEvent.fill(composer, "Unsent");
    const showPrompt = async (id: string) => {
      const requestId = RuntimeRequestId.make(id);
      const events = opening(
        [],
        [
          {
            ...itemBase(id, 0),
            type: "user_input_request",
            requestId,
            responseMode: "message",
            questions:
              id === "empty"
                ? []
                : [
                    {
                      id: "choice",
                      header: "Choose",
                      question: "Which color?",
                      options: [{ label: "Blue", description: "Ocean" }],
                      multiSelect: true,
                      allowCustomAnswer: false,
                    },
                    { id: "notes", header: "Notes", question: "Other details?", options: [] },
                  ],
          },
        ],
        undefined,
        full,
        {
          ...fixture,
          runtimeRequests: [
            {
              ...pendingRequest,
              id: requestId,
              kind: "user_input",
              responseCapability: { type: "message" },
            },
          ],
        },
      );
      await act(() => {
        sources[0]!.dispatchEvent(new MessageEvent("message", { data: encodeEvent(events[1]!) }));
      });
    };
    await showPrompt("empty");
    await expect.element(composer).toHaveValue("Unsent");
    await showPrompt("first");
    await userEvent.click(screen.getByRole("button", { name: /Blue/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Your answer" }), "Matte");
    await userEvent.click(screen.getByRole("button", { name: "Submit" }));
    await showPrompt("second");
    await expect
      .element(screen.getByRole("button", { name: /Blue/ }))
      .toHaveAttribute("aria-pressed", "false");
    await userEvent.click(screen.getByLabelText("Dismiss question without answering"));
    expect(actions).toEqual([
      {
        type: "user_input.respond",
        shareId: SHARE_ID,
        requestId: "first",
        answers: { choice: ["Blue"], notes: "Matte" },
      },
      { type: "user_input.dismiss", shareId: SHARE_ID, requestId: "second" },
    ]);
    await act(() => {
      sources[0]!.dispatchEvent(new MessageEvent("message", { data: encodeEvent(initial[1]!) }));
    });
    await expect.element(composer).toHaveValue("Unsent");
  });

  it("loads earlier guest turns past notifications until reaching the earlier user message", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    const notice: OrchestrationV2TurnItem = {
      ...itemBase("notice-1", 1),
      type: "notification",
      source: { kind: "monitor" },
      outcome: "completed",
      summary: "Checks finished",
    };
    const prompt: OrchestrationV2TurnItem = {
      ...itemBase("prompt-0", 0),
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("prompt-0"),
      inputIntent: "turn_start",
      text: "Original user request",
      attachments: [],
    };
    const row = (item: OrchestrationV2TurnItem) => ({
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    });
    const cursors: string[] = [];
    using _fetch = vi.spyOn(window, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(`${GUEST_HISTORY_ROUTE}?`)) {
        const cursor = new URL(url, window.location.origin).searchParams.get("cursor")!;
        cursors.push(cursor);
        const page: OrchestrationV2ThreadHistoryPage =
          cursor === "cursor-2"
            ? {
                snapshotSequence: 1,
                items: [row(notice)],
                nextCursor: "cursor-1",
                hasMoreHistory: true,
                hasEarlierUserMessage: true,
              }
            : {
                snapshotSequence: 1,
                items: [row(prompt)],
                nextCursor: null,
                hasMoreHistory: false,
              };
        return new Response(encodeHistoryPage(page), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 204 });
    });
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(
        fakeEventSource(
          opening([run("run-1", 1, "completed")], [reply("tail", 2, "Latest reply")], "cursor-2"),
        ) as never,
      );
    await using screen = await render(<GuestPage />);
    await expect.element(screen.getByText("Latest reply")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Load earlier turns" }));
    await expect.element(screen.getByText("Original user request")).toBeInTheDocument();
    expect(cursors).toEqual(["cursor-2", "cursor-1"]);
  });
});
