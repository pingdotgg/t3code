import { LegendListRef } from "@legendapp/list/react";
import {
  type AnychatMessage,
  EnvironmentId,
  RuntimeRequestId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { createRef, type ComponentProps, useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { ExpandedImageDialog } from "../../components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../../components/chat/ExpandedImagePreview";
import { MessagesTimeline } from "../../components/chat/MessagesTimeline";
import type { TimelineViewport } from "../../components/chat/timelineViewport";
import type { PendingApproval } from "../../session-logic";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { postAnychatMessage } from "./anychatApi";
import type { AnychatAccess } from "./anychatConnection";
import { useAnychatBusyBeforeT3, useAnychatSource } from "./anychatSource";

const mockState = vi.hoisted(() => ({
  project: "t3" as string | null | undefined,
  access: null as AnychatAccess | null,
  renewed: null as AnychatAccess | null,
  pendingRenewal: null as Promise<AnychatAccess> | null,
  accessCalls: [] as Array<boolean>,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./anychatConnection"), async (original) => ({
  ...(await original()),
  useAnychatProject: () => mockState.project,
  // Renewing a ticket updates every reader of the access, as the shared atom does.
  useAnychatAccess: () =>
    useSyncExternalStore(
      (listener) => {
        mockState.listeners.add(listener);
        return () => mockState.listeners.delete(listener);
      },
      () => mockState.access,
    ),
  anychatAccess: async (_environmentId, refresh) => {
    mockState.accessCalls.push(refresh);
    if (refresh && mockState.pendingRenewal !== null) return mockState.pendingRenewal;
    if (refresh && mockState.renewed !== null) {
      mockState.access = mockState.renewed;
      for (const listener of mockState.listeners) listener();
    }
    return refresh ? mockState.renewed : mockState.access;
  },
}));

const environmentId = EnvironmentId.make("environment-1");
const threadRef: ScopedThreadRef = { environmentId, threadId: ThreadId.make("thread-1") };
const otherRef: ScopedThreadRef = { environmentId, threadId: ThreadId.make("thread-2") };
// Nothing listens on port 9, so images there fail to load.
const cookieAccess: AnychatAccess = {
  httpBase: "http://127.0.0.1:9/api/anychat",
  wsBase: "ws://127.0.0.1:9/api/anychat",
  query: {},
  credentials: true,
};
const ticketAccess = (ticket: string): AnychatAccess => ({
  ...cookieAccess,
  query: { wsTicket: ticket },
  credentials: false,
});
const FILES = "http://127.0.0.1:9/api/anychat/v1/projects/t3/threads/thread-1/files";

class FakeEventSource {
  static instances: Array<FakeEventSource> = [];
  readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  readyState = 1;
  closed = false;
  constructor(
    readonly url: string,
    readonly init?: EventSourceInit,
  ) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(new MessageEvent(type, { data: JSON.stringify(data) }));
    }
  }
}

interface PendingLoad {
  readonly url: string;
  readonly method: string;
  readonly resolve: (messages: ReadonlyArray<AnychatMessage>, busy?: boolean) => void;
  readonly fail: (status: number, detail: string) => void;
}
let loads: Array<PendingLoad> = [];
const gets = () => loads.filter((load) => load.method === "GET");

const message = (
  id: string,
  role: string,
  text: string,
  files: ReadonlyArray<string> = [],
): AnychatMessage => ({ id, role, text, ts: "2026-12-02T00:00:01Z", files });

type TimelineProps = ComponentProps<typeof MessagesTimeline>;

function Harness(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly timeline?: Partial<TimelineProps> | undefined;
}) {
  const source = useAnychatSource(props.threadRef);
  return (
    <>
      <output data-testid="source">{`${source.status} busy=${source.busy}`}</output>
      <MessagesTimeline
        isWorking={false}
        listRef={createRef<LegendListRef | null>()}
        latestRun={null}
        turnDiffSummaries={[]}
        runs={[]}
        routeThreadKey="environment-1:thread-1"
        onOpenThread={() => {}}
        supportsConversationRollback={false}
        onRevertToTurnCount={() => {}}
        isRevertingCheckpoint={false}
        onImageExpand={() => {}}
        activeThreadEnvironmentId={environmentId}
        markdownCwd={undefined}
        resolvedTheme="light"
        timestampFormat="locale"
        workspaceRoot={undefined}
        anchorMessageId={null}
        onAnchorReady={() => {}}
        onAnchorSizeChanged={() => {}}
        contentInsetEndAdjustment={0}
        emptyPlaceholderInset={0}
        liveFollowEnabled
        onIsAtEndChange={() => {}}
        chatPresentation
        hideEmptyPlaceholder={source.status !== "ready"}
        {...(source.error === null
          ? {}
          : {
              historyControls: {
                hasMoreHistory: false,
                loading: false,
                error: source.error,
                onLoadEarlier: () => {},
              },
            })}
        {...props.timeline}
        timelineEntries={source.entries}
      />
    </>
  );
}

/** Renders the source's rows over a fake event stream and fetch, which it restores when disposed. */
async function renderSource(
  options: {
    readonly project?: string | null | undefined;
    readonly access?: AnychatAccess | null;
    readonly renewed?: AnychatAccess;
    readonly timeline?: Partial<TimelineProps>;
  } = {},
) {
  mockState.project = "project" in options ? options.project : "t3";
  mockState.access = options.access === undefined ? cookieAccess : options.access;
  mockState.renewed = options.renewed ?? cookieAccess;
  mockState.accessCalls = [];
  mockState.pendingRenewal = null;
  FakeEventSource.instances = [];
  loads = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) =>
      // Other app code reads the environment through fetch too; only anychat loads are held.
      url.includes("/api/anychat/")
        ? new Promise<Response>((resolve) => {
            loads.push({
              url,
              method: init?.method ?? "GET",
              resolve: (messages, busy = false) =>
                resolve(
                  Response.json({
                    thread: { key: "thread-1", title: "Plan", status: "open", busy },
                    messages,
                  }),
                ),
              fail: (status, detail) => resolve(new Response(detail, { status })),
            });
          })
        : Promise.resolve(new Response(null, { status: 404 })),
    ),
  );
  const container = document.createElement("div");
  container.style.cssText = "height: 600px; width: 800px; display: flex; flex-direction: column;";
  const screen = await render(<Harness threadRef={threadRef} timeline={options.timeline} />, {
    container,
  });
  const disposeScreen = screen[Symbol.asyncDispose].bind(screen);
  return Object.assign(screen, {
    status: () => screen.getByTestId("source"),
    [Symbol.asyncDispose]: async () => {
      await disposeScreen();
      vi.unstubAllGlobals();
    },
  });
}

/** Every text the container showed from now on. */
function textsShown(container: HTMLElement): ReadonlyArray<string> & Disposable {
  const texts: Array<string> = [];
  const observer = new MutationObserver(() => texts.push(container.textContent ?? ""));
  observer.observe(container, { subtree: true, childList: true, characterData: true });
  return Object.assign(texts, { [Symbol.dispose]: () => observer.disconnect() });
}

describe("useAnychatSource in the native timeline", () => {
  it("makes no request, ticket or stream while Chat threads are off or loading", async () => {
    for (const project of [null, undefined]) {
      // Effects run inside render, so any request would already have started.
      await using screen = await renderSource({ project });
      await expect
        .element(screen.status())
        .toHaveTextContent(project === null ? "disabled busy=false" : "pending busy=false");
      expect(loads).toEqual([]);
      expect(mockState.accessCalls).toEqual([]);
      expect(FakeEventSource.instances).toEqual([]);
    }
  });

  it("draws both sides as native rows and follows the event stream", async () => {
    await using screen = await renderSource();
    await expect.element(screen.status()).toHaveTextContent("loading busy=false");
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    expect(gets()[0]!.url).toBe(
      "http://127.0.0.1:9/api/anychat/v1/projects/t3/threads/thread-1/messages",
    );
    await act(() =>
      gets()[0]!.resolve([
        message("u1", "user", "Draw the plan"),
        message("a1", "agent", "Here is **the plan**."),
        message("n1", "system", "The agent restarted."),
      ]),
    );
    await expect.element(screen.getByText("Draw the plan")).toBeVisible();
    await expect.element(screen.getByText("the plan", { exact: true })).toBeVisible();
    const bubble = screen
      .getByText("Draw the plan")
      .element()
      .closest("[data-user-message-bubble]");
    expect(bubble).not.toBeNull();
    // The notice is a divider, not an answer.
    const notice = screen.getByText("The agent restarted.").element();
    expect(notice.closest('[data-timeline-row-kind="message"]')?.textContent).not.toContain(
      "T3 Code",
    );
    // The agent's answer carries its time, as a native answer does.
    const answerRow = page.elementLocator(
      screen
        .getByText("the plan", { exact: true })
        .element()
        .closest('[data-timeline-row-kind="message"]')!,
    );
    await expect
      .element(
        answerRow.getByText(formatDayAwareTimestamp("2026-12-02T00:00:01Z", "locale"), {
          exact: true,
        }),
      )
      .toBeInTheDocument();

    const [events] = FakeEventSource.instances;
    expect(events?.url).toBe(
      "http://127.0.0.1:9/api/anychat/v1/projects/t3/threads/thread-1/events",
    );
    expect(events?.init?.withCredentials).toBe(true);
    await act(() => events!.emit("busy", { busy: true }));
    await expect.element(screen.status()).toHaveTextContent("ready busy=true");
    await act(() => events!.emit("sync"));
    await vi.waitFor(() => expect(gets()).toHaveLength(2));
    await act(() =>
      gets()[1]!.resolve([
        message("u1", "user", "Draw the plan"),
        message("a1", "agent", "Here is **the plan**."),
        message("a2", "agent", "Done."),
      ]),
    );
    await expect.element(screen.getByText("Done.")).toBeVisible();
    await act(() => events!.emit("busy", { busy: false }));
    await expect.element(screen.status()).toHaveTextContent("ready busy=false");
  });

  it("keeps the newest answer when an older load returns last", async () => {
    await using screen = await renderSource();
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const [events] = FakeEventSource.instances;
    await act(() => events!.emit("ready", { busy: false }));
    await vi.waitFor(() => expect(gets()).toHaveLength(2));
    const [older, newer] = gets();
    await act(() => newer!.resolve([message("a1", "agent", "Newest")]));
    await expect.element(screen.getByText("Newest")).toBeVisible();
    using shown = textsShown(screen.container);
    await act(() => older!.resolve([message("a0", "agent", "Stale")]));
    await act(() => events!.emit("sync"));
    await vi.waitFor(() => expect(gets()).toHaveLength(3));
    await act(() =>
      gets()[2]!.resolve([message("a1", "agent", "Newest"), message("a2", "agent", "Final")]),
    );
    await expect.element(screen.getByText("Final")).toBeVisible();
    expect(shown.some((text) => text.includes("Stale"))).toBe(false);
  });

  it("keeps a busy event over the busy flag of a load that started before it", async () => {
    await using screen = await renderSource();
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const [events] = FakeEventSource.instances;
    await act(() => events!.emit("sync"));
    await act(() => events!.emit("busy", { busy: false }));
    await act(() =>
      gets()
        .at(-1)!
        .resolve([message("a1", "agent", "Answer")], true),
    );
    await expect.element(screen.getByText("Answer")).toBeVisible();
    await expect.element(screen.status()).toHaveTextContent("ready busy=false");
  });

  it("loads again after a send instead of showing the send's own answer", async () => {
    await using screen = await renderSource();
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() => gets()[0]!.resolve([message("u1", "user", "First")]));
    await expect.element(screen.getByText("First")).toBeVisible();
    const sent = postAnychatMessage({
      environmentId,
      project: "t3",
      threadId: threadRef.threadId,
      body: { text: "Second", session_id: "thread-1" },
    });
    await vi.waitFor(() => expect(loads.filter((load) => load.method === "POST")).toHaveLength(1));
    using shown = textsShown(screen.container);
    // The send's answer is older than the agent's reply that a later load returns.
    await act(async () => {
      loads.find((load) => load.method === "POST")!.resolve([message("u2", "user", "Stale page")]);
      await sent;
    });
    await vi.waitFor(() => expect(gets()).toHaveLength(2));
    await act(() =>
      gets()[1]!.resolve([
        message("u1", "user", "First"),
        message("u2", "user", "Second"),
        message("a1", "agent", "Got it"),
      ]),
    );
    await expect.element(screen.getByText("Got it")).toBeVisible();
    expect(shown.some((text) => text.includes("Stale page"))).toBe(false);
  });

  it("shows a failed first load, and the native empty state for an empty thread", async () => {
    await using screen = await renderSource();
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() => gets()[0]!.fail(502, "Chat is unreachable"));
    await expect.element(screen.status()).toHaveTextContent("error busy=false");
    await expect.element(screen.getByText("Chat is unreachable")).toBeVisible();
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    await act(() => FakeEventSource.instances[0]!.emit("sync"));
    await act(() => gets()[1]!.resolve([]));
    await expect.element(screen.status()).toHaveTextContent("ready busy=false");
    await expect
      .element(screen.getByText("Send a message to start the conversation."))
      .toBeVisible();
  });

  it("keeps the page through a reconnect and resets it for another thread", async () => {
    await using screen = await renderSource({
      access: ticketAccess("first"),
      renewed: ticketAccess("second"),
    });
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() => gets()[0]!.resolve([message("a1", "agent", "Kept")]));
    await expect.element(screen.getByText("Kept")).toBeVisible();
    // A refused stream (an expired ticket) connects again with a new ticket.
    const [first] = FakeEventSource.instances;
    first!.readyState = EventSource.CLOSED;
    await act(() => first!.emit("error"));
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), { timeout: 6_000 });
    expect(FakeEventSource.instances[1]!.url).toContain("wsTicket=second");
    await expect.element(screen.getByText("Kept")).toBeVisible();

    await screen.rerender(<Harness threadRef={otherRef} />);
    await expect.element(screen.status()).toHaveTextContent("loading busy=false");
    expect(screen.container.textContent).not.toContain("Kept");
    await vi.waitFor(() => expect(gets().at(-1)!.url).toContain("/threads/thread-2/messages"));
  });

  it("connects again after a ticket request fails", async () => {
    await using _screen = await renderSource({ access: null, renewed: cookieAccess });
    expect(FakeEventSource.instances).toEqual([]);
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1), { timeout: 6_000 });
    // The retry asks for a new ticket.
    expect(mockState.accessCalls.filter((refresh) => refresh)).toEqual([true]);
  });

  it("shows files on both sides and no empty bubble or answer label for files alone", async () => {
    await using screen = await renderSource();
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() =>
      gets()[0]!.resolve([
        message("u1", "user", "", ["sketch.png"]),
        message("a1", "agent", "", ["plan.pdf"]),
      ]),
    );
    await expect.element(screen.getByRole("img", { name: "sketch.png" })).toBeInTheDocument();
    await expect
      .element(screen.getByRole("link", { name: "Download plan.pdf" }))
      .toHaveAttribute("href", `${FILES}/plan.pdf`);
    expect(screen.container.textContent).not.toContain("(empty response)");
    const bubbles = screen.container.querySelectorAll("[data-user-message-bubble]");
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]!.classList.contains("bg-message")).toBe(false);
    expect(bubbles[0]!.classList.contains("p-3")).toBe(false);
  });

  it("opens no preview once the row has left while its ticket loads", async () => {
    const onImageExpand = vi.fn((_preview: ExpandedImagePreview) => {});
    let renew: (access: AnychatAccess) => void = () => {};
    await using screen = await renderSource({
      access: ticketAccess("first"),
      renewed: ticketAccess("second"),
      timeline: { onImageExpand },
    });
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() => gets()[0]!.resolve([message("a1", "agent", "Chart", ["chart.png"])]));
    mockState.pendingRenewal = new Promise<AnychatAccess>((resolve) => {
      renew = resolve;
    });
    await screen.getByRole("button", { name: "Preview chart.png" }).click();
    await screen.rerender(<Harness threadRef={otherRef} timeline={{ onImageExpand }} />);
    await expect.element(screen.getByRole("img", { name: "chart.png" })).not.toBeInTheDocument();
    await act(() => renew(ticketAccess("second")));
    expect(onImageExpand).not.toHaveBeenCalled();
  });

  it("opens a file with a new ticket on a connection without cookies", async () => {
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    await using screen = await renderSource({
      access: ticketAccess("first"),
      renewed: ticketAccess("second"),
    });
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() => gets()[0]!.resolve([message("a1", "agent", "Report", ["report.pdf"])]));
    const link = screen.getByRole("link", { name: "Download report.pdf" });
    await expect.element(link).toHaveAttribute("href", expect.stringContaining("wsTicket=first"));
    await link.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(open).toHaveBeenCalledWith(
      `${FILES}/report.pdf?wsTicket=second`,
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("reloads a failed image once with a new ticket", async () => {
    await using screen = await renderSource({
      access: ticketAccess("first"),
      renewed: ticketAccess("second"),
    });
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() => gets()[0]!.resolve([message("a1", "agent", "Chart", ["chart.png"])]));
    const image = screen.getByRole("img", { name: "chart.png" });
    // The renewed image fails too, since nothing serves it, and is not renewed again.
    await vi.waitFor(() => {
      const element = image.element() as HTMLImageElement;
      expect(element.src).toContain("wsTicket=second");
      expect(element.complete).toBe(true);
    });
    expect(mockState.accessCalls.filter((refresh) => refresh)).toEqual([true]);
  });

  it("opens an image in the preview with a new ticket that it can renew", async () => {
    const onImageExpand = vi.fn((_preview: ExpandedImagePreview) => {});
    await using screen = await renderSource({
      access: ticketAccess("first"),
      renewed: ticketAccess("second"),
      timeline: { onImageExpand },
    });
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() =>
      gets()[0]!.resolve([message("a1", "agent", "Charts", ["a.png", "notes.txt", "b.png"])]),
    );
    await screen.getByRole("button", { name: "Preview b.png" }).click();
    await vi.waitFor(() => expect(onImageExpand).toHaveBeenCalledTimes(1));
    const preview = onImageExpand.mock.calls[0]![0];
    expect(preview.index).toBe(1);
    expect(preview.images.map((image) => image.src)).toEqual([
      `${FILES}/a.png?wsTicket=second`,
      `${FILES}/b.png?wsTicket=second`,
    ]);
    mockState.renewed = ticketAccess("third");
    await expect(preview.images[1]!.renewSrc?.()).resolves.toBe(`${FILES}/b.png?wsTicket=third`);
  });

  it("hands the native list to the composer's page keys while mounted", async () => {
    const detach = vi.fn();
    const attached: Array<TimelineViewport> = [];
    const screen = await renderSource({
      timeline: {
        onViewportAttach: (viewport) => {
          attached.push(viewport);
          return detach;
        },
      },
    });
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() => gets()[0]!.resolve([message("a1", "agent", "Answer")]));
    await expect.element(screen.getByText("Answer")).toBeVisible();
    expect(attached.at(-1)!.scrollNode.contains(screen.getByText("Answer").element())).toBe(true);
    const detachedBefore = detach.mock.calls.length;
    await screen[Symbol.asyncDispose]();
    expect(detach.mock.calls.length).toBe(detachedBefore + 1);
  });

  it("shows a pending approval of the thread's T3 run and answers it", async () => {
    const onRespondToApproval = vi.fn(async () => {});
    const approval: PendingApproval = {
      requestId: RuntimeRequestId.make("request-1"),
      requestKind: "command",
      createdAt: "2026-12-02T00:00:00Z",
      detail: "git push",
      responseCapability: "live",
    };
    await using screen = await renderSource({
      timeline: { pendingApprovals: [approval], canOperateThread: true, onRespondToApproval },
    });
    await vi.waitFor(() => expect(gets()).toHaveLength(1));
    await act(() => gets()[0]!.resolve([message("u1", "user", "Push it")]));
    const card = screen.getByRole("group", { name: "Command approval" });
    await expect.element(card).toBeVisible();
    await expect.element(card.getByText("git push")).toBeVisible();
    await card.getByRole("button", { name: "Approve" }).click();
    expect(onRespondToApproval).toHaveBeenCalledWith(approval.requestId, "accept");
  });
});

describe("the preview's expired image", () => {
  it("renews its link once, then shows the failure", async () => {
    const renewSrc = vi.fn(async () => "http://127.0.0.1:9/renewed.png");
    await using _screen = await render(
      <ExpandedImageDialog
        preview={{
          index: 0,
          images: [{ name: "a.png", src: "http://127.0.0.1:9/a.png", renewSrc }],
        }}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByRole("alert")).toBeVisible();
    expect(renewSrc).toHaveBeenCalledTimes(1);
  });
});

describe("useAnychatBusyBeforeT3", () => {
  type Input = Parameters<typeof useAnychatBusyBeforeT3>[0];
  function Probe(props: Input) {
    return <output data-testid="probe">{String(useAnychatBusyBeforeT3(props))}</output>;
  }
  const idle: Input = { busy: false, t3Working: false, t3RunId: "run-1", awaitingUser: false };

  it("shows anychat's busy before T3's run, then trusts T3", async () => {
    await using screen = await render(<Probe {...idle} />);
    const probe = () => screen.getByTestId("probe");
    await expect.element(probe()).toHaveTextContent("false");
    // Busy before T3 has the new run.
    await screen.rerender(<Probe {...idle} busy />);
    await expect.element(probe()).toHaveTextContent("true");
    // T3 waits on the user: its footer shows that instead.
    await screen.rerender(<Probe {...idle} busy awaitingUser />);
    await expect.element(probe()).toHaveTextContent("false");
    // T3 starts the run and settles it; a stale busy does not revive it.
    await screen.rerender(<Probe {...idle} busy t3Working t3RunId="run-2" />);
    await expect.element(probe()).toHaveTextContent("false");
    await screen.rerender(<Probe {...idle} busy t3RunId="run-2" />);
    await expect.element(probe()).toHaveTextContent("false");
    await screen.rerender(<Probe {...idle} t3RunId="run-2" />);
    await expect.element(probe()).toHaveTextContent("false");
  });

  it("never reads a busy that began during T3 work as new work", async () => {
    await using screen = await render(<Probe {...idle} busy t3Working />);
    await expect.element(screen.getByTestId("probe")).toHaveTextContent("false");
    await screen.rerender(<Probe {...idle} busy />);
    await expect.element(screen.getByTestId("probe")).toHaveTextContent("false");
  });
});
