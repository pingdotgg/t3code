import {
  EventId,
  GUEST_COMMAND_OUTPUT_ROUTE,
  GUEST_RENDER_ROUTE,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GuestMessageId,
  GuestShareId,
  GuestStreamEvent,
  MessageId,
  ProviderDriverKind,
  RunId,
  TurnItemId,
  type GuestShareView,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { GuestPage } from "./GuestPage";

const SHARE_ID = "share-1";
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)));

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

const items: ReadonlyArray<OrchestrationV2TurnItem> = [
  {
    ...itemBase("user", 0),
    type: "user_message",
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make("user"),
    inputIntent: "turn_start",
    text: "Run the checks",
    attachments: [],
  },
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
];

const view: GuestShareView = {
  shareId: GuestShareId.make(SHARE_ID),
  title: "Fix login",
  guestName: "Sam",
  expiresAt: "2026-10-24T10:00:00.000Z",
  messages: [],
  model: { driver: ProviderDriverKind.make("codex"), name: "GPT-5.4", shortName: "5.4" },
};

/** The stream's opening, as the server sends it: the share, then the owner's snapshot. */
const opening = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<GuestStreamEvent> => [
  { type: "view", view },
  {
    type: "thread",
    item: {
      kind: "snapshot",
      snapshotSequence: 1,
      projection: {
        ...fixture,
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

/** One of the owner's thread events, numbered after the snapshot. */
const threadEvent = (
  sequence: number,
  event:
    | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
    | { readonly type: "run.updated"; readonly payload: OrchestrationV2Run },
): GuestStreamEvent => {
  const common = {
    id: EventId.make(`event-${sequence}`),
    threadId,
    providerInstanceId: fixture.thread.providerInstanceId,
    occurredAt: finished,
  };
  return {
    type: "thread",
    item: {
      kind: "event",
      sequence,
      event:
        event.type === "run.updated"
          ? { ...common, type: "run.updated", runId: event.payload.id, payload: event.payload }
          : {
              ...common,
              type: "turn-item.updated",
              driver: ProviderDriverKind.make("codex"),
              payload: event.payload,
            },
    },
  };
};

const finalOutput = JSON.stringify({
  kind: "replace",
  text: "4 files checked\n",
  truncated: false,
  running: false,
});

type FakeSocketHandle = EventTarget & {
  readonly url: string;
  readyState: number;
  readonly sent: Array<string | ArrayBufferLike | Blob | ArrayBufferView>;
  close: (code?: number, reason?: string) => void;
};

/**
 * Delivers the opening as soon as the guest WebSocket subscribes, unless `failBeforeOpen` is set.
 * `sockets` collects each created socket so tests can inspect sent pings and drive live events.
 */
function fakeWebSocket(
  events: ReadonlyArray<GuestStreamEvent>,
  sockets: Array<FakeSocketHandle> = [],
  options?: {
    readonly failBeforeOpen?: boolean;
    readonly closeCode?: number;
  },
) {
  return class extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readyState = 0;
    readonly sent: Array<string | ArrayBufferLike | Blob | ArrayBufferView> = [];

    constructor(readonly url: string) {
      super();
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState === 3) return;
        if (options?.failBeforeOpen) {
          this.readyState = 3;
          this.dispatchEvent(new Event("error"));
          this.dispatchEvent(
            new CloseEvent("close", { code: options.closeCode ?? 1006, wasClean: false }),
          );
          return;
        }
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        for (const event of events) {
          this.dispatchEvent(new MessageEvent("message", { data: encodeEvent(event) }));
        }
      });
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
      this.sent.push(data);
    }

    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
    }
  };
}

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

describe("GuestPage", () => {
  it("shows the shared thread in the real timeline without opening an environment connection", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using _session = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    const sockets: Array<FakeSocketHandle> = [];
    using _ws = vi
      .spyOn(window, "WebSocket")
      .mockImplementation(
        fakeWebSocket(opening([run("run-1", 1, "completed")], items), sockets) as never,
      );
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource([]) as never);
    const container = document.createElement("div");
    container.style.cssText = "height: 900px; width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(<GuestPage />, { container });

    await expect.element(screen.getByText("All checks pass.")).toBeVisible();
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
    // Guests cannot act on the thread, so no control offers to.
    expect(screen.container.querySelector('[aria-label="Fork from this response"]')).toBeNull();
    expect(
      sockets.map((socket) => new URL(socket.url).pathname + new URL(socket.url).search),
    ).toEqual([`${GUEST_ROUTE_PREFIX}/ws?${GUEST_SHARE_PARAM}=${SHARE_ID}`]);
    // The composer names the thread's model, as the owner's does, with nothing to pick.
    await expect.element(screen.getByLabelText("Model: GPT-5.4")).toBeVisible();
  });

  it("sends attached files with the message, as form data", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using fetchSpy = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    using _ws = vi
      .spyOn(window, "WebSocket")
      .mockImplementation(fakeWebSocket(opening([run("run-1", 1, "completed")], items)) as never);
    await using screen = await render(<GuestPage />);

    await expect.element(screen.getByLabelText("Attach files")).toBeVisible();
    const notes = new File(["hello"], "notes.txt", { type: "text/plain" });
    await userEvent.upload(screen.getByLabelText("Files to attach"), notes);
    await expect.element(screen.getByText("notes.txt")).toBeVisible();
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
    expect(form.get("text")).toBe("");
    expect((form.get("file") as File).name).toBe("notes.txt");
    // Sent files leave the composer.
    await expect.element(screen.getByText("notes.txt")).not.toBeInTheDocument();
  });

  it("does not send when Shift is released while Enter is held, but a fresh Enter does", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using fetchSpy = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource(opening([run("run-1", 1, "completed")], items)) as never);
    await using screen = await render(<GuestPage />);

    const composer = screen.getByRole("textbox");
    await userEvent.fill(composer, "first line");
    const textarea = composer.element();
    const press = (init: KeyboardEventInit) =>
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
      );
    const posts = () =>
      fetchSpy.mock.calls.filter(([url]) => url === `/api/guest/messages?share=${SHARE_ID}`);

    press({ shiftKey: true });
    press({ repeat: true });
    expect(posts()).toHaveLength(0);
    press({});
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
  });

  it("follows the end as replies stream, and shows the guest's own message even after they scrolled up", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using _session = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    const sockets: Array<FakeSocketHandle> = [];
    // Enough turns that the thread overflows the page.
    const longItems = Array.from({ length: 12 }, (_, index) =>
      reply(
        `reply-${index}`,
        index,
        `Reply ${index}\n\n${"A long paragraph about the change. ".repeat(20)}`,
      ),
    );
    using _ws = vi
      .spyOn(window, "WebSocket")
      .mockImplementation(
        fakeWebSocket(opening([run("run-1", 1, "running")], longItems), sockets) as never,
      );
    const send = (event: GuestStreamEvent) =>
      sockets.at(-1)!.dispatchEvent(new MessageEvent("message", { data: encodeEvent(event) }));
    const container = document.createElement("div");
    container.style.cssText = "height: 600px; width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(<GuestPage />, { container });
    await expect.element(screen.getByText("Reply 11")).toBeInTheDocument();
    const scroller = () =>
      screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const expectAtEnd = () =>
      vi.waitFor(() => {
        const node = scroller();
        expect(node.scrollHeight - node.scrollTop - node.clientHeight).toBeLessThan(2);
      });
    await expectAtEnd();

    // A new reply streams in at the end.
    send(
      threadEvent(2, {
        type: "turn-item.updated",
        payload: {
          ...reply(
            "reply-new",
            20,
            `Newest reply\n\n${"More words as the agent writes. ".repeat(30)}`,
          ),
          streaming: true,
        },
      }),
    );
    await expect.element(screen.getByText("Newest reply")).toBeInTheDocument();
    await expectAtEnd();

    // The guest reads back a little, then sends: their message comes into view anyway, as the
    // owner's own send does.
    const node = scroller();
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
    node.scrollTop = node.scrollTop - 400;
    node.dispatchEvent(new Event("scroll"));
    await expect.element(screen.getByRole("button", { name: /scroll to/i })).toBeVisible();

    // The guest sends; their message waits at the end for the owner.
    const waiting = {
      id: GuestMessageId.make("guest-1"),
      text: "Can you also check the logout flow?",
      status: "pending" as const,
      submittedAt: "2026-10-23T10:01:00.000Z",
    };
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), waiting.text);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    send({ type: "view", view: { ...view, messages: [waiting] } });
    await expect.element(screen.getByText(waiting.text)).toBeInTheDocument();
    await expectAtEnd();

    // The owner sends it: the run ends, the message becomes a row, and a new run's reply grows.
    const sent = { ...waiting, status: "sent" as const };
    send(threadEvent(3, { type: "run.updated", payload: run("run-1", 1, "completed") }));
    send({ type: "view", view: { ...view, messages: [sent] } });
    send(threadEvent(4, { type: "run.updated", payload: run("run-2", 2, "running") }));
    send(
      threadEvent(5, {
        type: "turn-item.updated",
        payload: {
          ...itemBase("guest-row", 30, "run-2"),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("guest-row"),
          inputIntent: "turn_start",
          text: `Message from guest Sam, sent by the owner: ${sent.text}`,
          attachments: [],
          context: {
            version: 1,
            guest: { guestMessageId: sent.id, name: "Sam", text: sent.text },
            records: [],
          },
        },
      }),
    );
    await expectAtEnd();
    for (const [index, words] of [10, 40, 120].entries()) {
      send(
        threadEvent(6 + index, {
          type: "turn-item.updated",
          payload: {
            ...reply(
              "logout-reply",
              31,
              `Logout reply\n\n${"Checking the logout flow now. ".repeat(words)}`,
              "run-2",
            ),
            streaming: true,
          },
        }),
      );
      await expectAtEnd();
      await expect.element(screen.getByText("Logout reply")).toBeInTheDocument();
    }
  });

  it("falls back to EventSource when the WebSocket fails before opening", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using _session = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    const sockets: Array<FakeSocketHandle> = [];
    using _ws = vi
      .spyOn(window, "WebSocket")
      .mockImplementation(fakeWebSocket([], sockets, { failBeforeOpen: true }) as never);
    const sources: Array<EventTarget> = [];
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(
        fakeEventSource(opening([run("run-1", 1, "completed")], items), sources) as never,
      );
    await using screen = await render(<GuestPage />);

    await expect.element(screen.getByText("All checks pass.")).toBeVisible();
    expect(sockets).toHaveLength(1);
    expect(
      sources.some((s) => (s as { url?: string }).url?.startsWith(`${GUEST_ROUTE_PREFIX}/stream`)),
    ).toBe(true);
  });

  it("pings while open, ignores pong, closes cleanly on ended, and reconnects with bounded backoff on transient drops", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using _session = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));

    const pingCallbacks: Array<() => void> = [];
    const realSetInterval = window.setInterval.bind(window);
    using _interval = vi.spyOn(window, "setInterval").mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (timeout === 55_000 && typeof handler === "function") {
        pingCallbacks.push(handler as () => void);
        return 999_001 as unknown as number;
      }
      return realSetInterval(handler, timeout, ...(args as []));
    }) as typeof window.setInterval);

    const captureNextTimeout = (fn: () => void) => {
      const realSetTimeout = window.setTimeout.bind(window);
      let captured: { readonly delay: number; readonly callback: () => void } | null = null;
      using _timeout = vi.spyOn(window, "setTimeout").mockImplementation(((
        handler: TimerHandler,
        timeout?: number,
        ...args: unknown[]
      ) => {
        if (typeof timeout === "number" && typeof handler === "function" && captured === null) {
          captured = { delay: timeout, callback: handler as () => void };
          return 999_101 as unknown as number;
        }
        return realSetTimeout(handler, timeout, ...(args as []));
      }) as typeof window.setTimeout);
      fn();
      return captured as { readonly delay: number; readonly callback: () => void } | null;
    };

    const sockets: Array<FakeSocketHandle> = [];
    using _ws = vi
      .spyOn(window, "WebSocket")
      .mockImplementation(
        fakeWebSocket(opening([run("run-1", 1, "completed")], items), sockets) as never,
      );
    await using screen = await render(<GuestPage />);

    await expect.element(screen.getByText("All checks pass.")).toBeVisible();
    expect(sockets).toHaveLength(1);
    expect(pingCallbacks).toHaveLength(1);

    pingCallbacks[0]!();
    expect(sockets[0]!.sent).toEqual(["ping"]);
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: "pong" }));

    // Transient drop schedules reconnect at 1s; reopening resets backoff to 1s; dropping before
    // reopen backs off to 2s.
    const firstRetry = captureNextTimeout(() => sockets[0]!.close(1006, "network drop"));
    expect(firstRetry?.delay).toBe(1_000);
    firstRetry!.callback();
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    await vi.waitFor(() => expect(sockets[1]!.readyState).toBe(1));

    const secondRetry = captureNextTimeout(() => sockets[1]!.close(1006, "network drop"));
    expect(secondRetry?.delay).toBe(1_000);
    const thirdRetry = captureNextTimeout(() => {
      secondRetry!.callback();
      sockets[2]!.close(1006, "still offline");
    });
    expect(thirdRetry?.delay).toBe(2_000);
    thirdRetry!.callback();
    await vi.waitFor(() => expect(sockets).toHaveLength(4));
    await vi.waitFor(() => expect(sockets[3]!.readyState).toBe(1));

    // Receiving `ended` closes cleanly without scheduling another reconnect.
    const afterEnded = captureNextTimeout(() =>
      sockets[3]!.dispatchEvent(
        new MessageEvent("message", { data: encodeEvent({ type: "ended" }) }),
      ),
    );
    await expect.element(screen.getByText("This link has ended")).toBeVisible();
    expect(sockets[3]!.readyState).toBe(3);
    expect(afterEnded).toBeNull();
  });

  it("marks the share rejected on custom auth/gone close codes without reconnecting", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using _session = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    const sockets: Array<FakeSocketHandle> = [];
    using _ws = vi
      .spyOn(window, "WebSocket")
      .mockImplementation(
        fakeWebSocket([], sockets, { failBeforeOpen: true, closeCode: 4401 }) as never,
      );
    const sources: Array<EventTarget> = [];
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource([], sources) as never);
    await using screen = await render(<GuestPage />);

    await expect.element(screen.getByText("This link has ended or is not valid")).toBeVisible();
    expect(sockets).toHaveLength(1);
    expect(sources).toHaveLength(0);
  });

  it("falls back to SSE and surfaces revocation when the edge opens WS (101) then closes before snapshot", async () => {
    using _page = visit(`/guest?share=${SHARE_ID}`);
    using _session = vi
      .spyOn(window, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    const sockets: Array<FakeSocketHandle> = [];
    using _ws = vi
      .spyOn(window, "WebSocket")
      .mockImplementation(fakeWebSocket([], sockets) as never);
    const sources: Array<EventTarget> = [];
    using _stream = vi
      .spyOn(window, "EventSource")
      .mockImplementation(fakeEventSource([], sources) as never);
    await using screen = await render(<GuestPage />);

    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(sockets[0]!.readyState).toBe(1));
    // Edge closes 1000 after host rejected /api/guest/ws upgrade — no snapshot ever arrived.
    sockets[0]!.close(1000, "closed_by_host");
    await vi.waitFor(() => expect(sources).toHaveLength(1));
    // SSE hits HTTP 401/404 and closes with readyState CLOSED -> marks link ended instead of looping WS.
    Object.defineProperty(sources[0]!, "readyState", { value: EventSource.CLOSED });
    sources[0]!.dispatchEvent(new Event("error"));

    await expect.element(screen.getByText("This link has ended or is not valid")).toBeVisible();
    expect(sockets).toHaveLength(1);
  });
});
