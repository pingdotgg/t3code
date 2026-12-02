import {
  type AnychatMessage,
  type AnychatStatus,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { TimelineViewport } from "../../components/chat/timelineViewport";
import type { PendingApproval } from "../../session-logic";
import type { AnychatAccess } from "./anychatConnection";
import { AnychatTimeline } from "./AnychatTimeline";

const mockState = vi.hoisted(() => ({
  status: null as AnychatStatus | null,
  access: null as AnychatAccess | null,
  renewed: null as AnychatAccess | null,
  accessCalls: [] as Array<boolean>,
}));

vi.mock(import("./anychatConnection"), async (original) => ({
  ...(await original()),
  useAnychatStatus: () => mockState.status,
  anychatAccess: async (_environmentId, refresh) => {
    mockState.accessCalls.push(refresh);
    return refresh ? mockState.renewed : mockState.access;
  },
}));

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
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
  readonly resolve: (messages: ReadonlyArray<AnychatMessage>, busy?: boolean) => void;
}
let loads: Array<PendingLoad> = [];

const message = (
  id: string,
  role: string,
  text: string,
  files: ReadonlyArray<string> = [],
): AnychatMessage => ({ id, role, text, ts: `2026-12-02T00:00:0${id.length}Z`, files });

/** Renders the timeline over a fake event stream and fetch, which it restores when disposed. */
async function renderTimeline(
  options: {
    readonly status?: AnychatStatus;
    readonly access?: AnychatAccess | null;
    readonly renewed?: AnychatAccess;
    readonly onCite?: ComponentProps<typeof AnychatTimeline>["onCite"];
    readonly timeline?: Partial<ComponentProps<typeof AnychatTimeline>>;
  } = {},
) {
  mockState.status = options.status ?? { enabled: true, project: "t3" };
  mockState.access = options.access === undefined ? cookieAccess : options.access;
  mockState.renewed = options.renewed ?? cookieAccess;
  mockState.accessCalls = [];
  FakeEventSource.instances = [];
  loads = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      // Other app code reads the environment through fetch too; only anychat loads are held.
      url.includes("/api/anychat/")
        ? new Promise<Response>((resolve) => {
            loads.push({
              url,
              resolve: (messages, busy = false) =>
                resolve(
                  Response.json({
                    thread: { key: threadId, title: "Plan", status: "open", busy },
                    messages,
                  }),
                ),
            });
          })
        : Promise.resolve(new Response(null, { status: 404 })),
    ),
  );
  const screen = await render(
    <div style={{ display: "flex", flexDirection: "column", height: 480 }}>
      <AnychatTimeline
        environmentId={environmentId}
        threadId={threadId}
        onCite={options.onCite ?? (() => true)}
        bottomInset={0}
        {...options.timeline}
      />
    </div>,
  );
  const disposeScreen = screen[Symbol.asyncDispose].bind(screen);
  return Object.assign(screen, {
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

describe("AnychatTimeline", () => {
  it("makes no request, ticket or stream while Chat threads are off", async () => {
    // Effects run inside render, so any request would already have started.
    await using _screen = await renderTimeline({ status: { enabled: false, project: "" } });
    expect(loads).toEqual([]);
    expect(mockState.accessCalls).toEqual([]);
    expect(FakeEventSource.instances).toEqual([]);
  });

  it("shows both sides with their files and follows the event stream", async () => {
    await using screen = await renderTimeline();
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    expect(loads[0]!.url).toBe(
      "http://127.0.0.1:9/api/anychat/v1/projects/t3/threads/thread-1/messages",
    );
    await act(() =>
      loads[0]!.resolve([
        message("u1", "user", "Draw the plan", ["sketch.png"]),
        message("a1", "agent", "Here is **the plan**.", ["plan.pdf"]),
      ]),
    );
    await expect.element(screen.getByText("Draw the plan")).toBeVisible();
    await expect.element(screen.getByText("the plan")).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "sketch.png" })).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "plan.pdf" });
    await expect
      .element(link)
      .toHaveAttribute(
        "href",
        "http://127.0.0.1:9/api/anychat/v1/projects/t3/threads/thread-1/files/plan.pdf",
      );

    const [events] = FakeEventSource.instances;
    expect(events?.url).toBe(
      "http://127.0.0.1:9/api/anychat/v1/projects/t3/threads/thread-1/events",
    );
    expect(events?.init?.withCredentials).toBe(true);
    await act(() => events!.emit("busy", { busy: true }));
    await expect.element(screen.getByRole("status")).toBeVisible();
    await act(() => events!.emit("sync"));
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    await act(() =>
      loads[1]!.resolve([
        message("u1", "user", "Draw the plan"),
        message("a1", "agent", "Here is **the plan**."),
        message("a22", "agent", "Done."),
      ]),
    );
    await expect.element(screen.getByText("Done.")).toBeVisible();
    await act(() => events!.emit("busy", { busy: false }));
    await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  });

  it("keeps the newest answer when an older load returns last", async () => {
    await using screen = await renderTimeline();
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const [events] = FakeEventSource.instances;
    await act(() => events!.emit("ready", { busy: false }));
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    const [older, newer] = loads;
    await act(() => newer!.resolve([message("a1", "agent", "Newest")]));
    await expect.element(screen.getByText("Newest")).toBeVisible();
    using shown = textsShown(screen.container);
    await act(() => older!.resolve([message("a0", "agent", "Stale")]));
    // Answers are handled in the order they arrive, so the older one is done before this one.
    await act(() => events!.emit("sync"));
    await vi.waitFor(() => expect(loads).toHaveLength(3));
    await act(() =>
      loads[2]!.resolve([message("a1", "agent", "Newest"), message("a2", "agent", "Final")]),
    );
    await expect.element(screen.getByText("Final")).toBeVisible();
    expect(shown.some((text) => text.includes("Stale"))).toBe(false);
  });

  it("keeps a busy event over the busy flag of a load that started before it", async () => {
    await using screen = await renderTimeline();
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const [events] = FakeEventSource.instances;
    await act(() => events!.emit("sync"));
    await act(() => events!.emit("busy", { busy: false }));
    await act(() => loads.at(-1)!.resolve([message("a1", "agent", "Answer")], true));
    await expect.element(screen.getByText("Answer")).toBeVisible();
    expect(screen.container.querySelector('[role="status"]')).toBeNull();
  });

  it("opens a file with a new ticket on a connection without cookies", async () => {
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    await using screen = await renderTimeline({
      access: ticketAccess("first"),
      renewed: ticketAccess("second"),
    });
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    await act(() => loads[0]!.resolve([message("a1", "agent", "Report", ["report.pdf"])]));
    const link = screen.getByRole("link", { name: "report.pdf" });
    await expect.element(link).toHaveAttribute("href", expect.stringContaining("wsTicket=first"));
    await link.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(open).toHaveBeenCalledWith(
      "http://127.0.0.1:9/api/anychat/v1/projects/t3/threads/thread-1/files/report.pdf?wsTicket=second",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("reloads a failed image once with a new ticket", async () => {
    await using screen = await renderTimeline({
      access: ticketAccess("first"),
      renewed: ticketAccess("second"),
    });
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    await act(() => loads[0]!.resolve([message("a1", "agent", "Chart", ["chart.png"])]));
    const image = screen.getByRole("img", { name: "chart.png" });
    // The renewed image fails too, since nothing serves it, and is not renewed again.
    await vi.waitFor(() => {
      const element = image.element() as HTMLImageElement;
      expect(element.src).toContain("wsTicket=second");
      expect(element.complete).toBe(true);
    });
    expect(mockState.accessCalls.filter((refresh) => refresh)).toEqual([true]);
  });

  it("cites a selected agent reply through the composer's callback", async () => {
    const onCite = vi.fn((_citation: unknown) => true);
    await using screen = await renderTimeline({ onCite });
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    await act(() =>
      loads[0]!.resolve([
        message("u1", "user", "Question"),
        message("a1", "agent", "Deploy on Friday after the freeze."),
      ]),
    );
    await userEvent.tripleClick(screen.getByText("Deploy on Friday after the freeze."));
    await page.getByRole("button", { name: "Cite selection in composer" }).click();
    expect(onCite).toHaveBeenCalledTimes(1);
    expect(onCite.mock.calls[0]?.[0]).toMatchObject({
      environmentId,
      threadId,
      messageId: "a1",
      text: "Deploy on Friday after the freeze.",
    });
  });

  it("hands its scroll container to the composer's page keys while mounted", async () => {
    const detach = vi.fn();
    const attached: Array<TimelineViewport> = [];
    const screen = await renderTimeline({
      timeline: {
        onViewportAttach: (viewport) => {
          attached.push(viewport);
          return detach;
        },
      },
    });
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    await act(() => loads[0]!.resolve([message("a1", "agent", "Answer")]));
    expect(attached).toHaveLength(1);
    const scrollNode = attached[0]!.scrollNode;
    expect(scrollNode.contains(screen.getByText("Answer").element())).toBe(true);
    expect(detach).not.toHaveBeenCalled();
    await screen[Symbol.asyncDispose]();
    expect(detach).toHaveBeenCalledTimes(1);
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
    await using screen = await renderTimeline({
      timeline: { pendingApprovals: [approval], canOperateThread: true, onRespondToApproval },
    });
    const card = screen.getByRole("group", { name: "Command approval" });
    await expect.element(card).toBeVisible();
    await expect.element(card.getByText("git push")).toBeVisible();
    await card.getByRole("button", { name: "Approve" }).click();
    expect(onRespondToApproval).toHaveBeenCalledWith(approval.requestId, "accept");
  });

  it("connects again after a ticket request fails", async () => {
    await using _screen = await renderTimeline({ access: null, renewed: cookieAccess });
    expect(FakeEventSource.instances).toEqual([]);
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1), { timeout: 6_000 });
    // The retry asks for a new ticket.
    expect(mockState.accessCalls.filter((refresh) => refresh)).toEqual([true]);
  });
});
