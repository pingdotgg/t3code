import { createMemoryHistory } from "@tanstack/react-router";
import {
  type AnychatMessage,
  type AnychatStatus,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { CHAT_REPLIES_DISPLAY_MODE } from "@t3tools/shared/displayModes";
import type * as Context from "effect/Context";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { openThreadFind } from "~/components/chat/threadFindStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";

import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

const CHAT_THREAD = "chat";
const STATUS: AnychatStatus = { enabled: true, project: "t3" };
const ACCESS = {
  httpBase: `${window.location.origin}/api/anychat`,
  wsBase: "",
  query: {},
  credentials: true,
};
const chatRef: ScopedThreadRef = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make(CHAT_THREAD),
};

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);
// The fake environment has no thread tags; the thread named "chat" stands for a tagged one.
vi.mock(import("@t3tools/contracts"), async (original) => ({
  ...(await original()),
  isAnychatThread: (thread) => (thread as { id?: string } | null | undefined)?.id === CHAT_THREAD,
}));
vi.mock(import("./anychatConnection"), async (original) => ({
  ...(await original()),
  useAnychatStatus: () => STATUS,
  useAnychatProject: () => STATUS.project,
  useAnychatAccess: () => ACCESS,
  readAnychatStatus: async () => STATUS,
  anychatAccess: async () => ACCESS,
}));

class FakeEventSource {
  static instances: Array<FakeEventSource> = [];
  readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  readyState = 1;
  constructor() {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {}
  emit(type: string, data: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(new MessageEvent(type, { data: JSON.stringify(data) }));
    }
  }
}

const MESSAGES: ReadonlyArray<AnychatMessage> = [
  { id: "u1", role: "user", text: "Plan the deploy", ts: "2026-12-02T00:00:01Z" },
  {
    id: "a1",
    role: "agent",
    text: "Hello from anychat, the deploy plan.",
    ts: "2026-12-02T00:00:02Z",
  },
];

/** The Chat thread with an HTML card that T3 drew after the first answer. */
function chatWithCard() {
  const thread = threadWithHistory(CHAT_THREAD, 1);
  const {
    messageId: _,
    text: __,
    streaming: ___,
    ...answer
  } = thread.items[1] as Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;
  const card = {
    ...answer,
    id: TurnItemId.make("chat-visual"),
    ordinal: 2,
    type: "dynamic_tool",
    toolName: "mcp__t3-code__html_render",
    input: null,
    output: { htmlRender: { attachmentId: "chat-visual", title: "Chart", height: 200 } },
  } satisfies OrchestrationV2TurnItem;
  return { ...thread, items: [...thread.items, card] };
}

/** Opens the Chat thread over the fake environment, with anychat answering `messages`. */
async function openChat(
  options: Parameters<typeof installFakeEnvironment>[1] = {},
  threads = [threadWithHistory(CHAT_THREAD, 1)],
) {
  // The app keeps its first connection's config, so every test serves Find.
  const environment = installFakeEnvironment(threads, {
    acceptCommands: true,
    threadFind: true,
    ...options,
  });
  const environmentFetch = globalThis.fetch;
  const posted: Array<unknown> = [];
  const state = { messages: MESSAGES, held: null as Array<() => void> | null };
  const anychatPage = () =>
    Response.json({
      thread: { key: CHAT_THREAD, title: "Chat", status: "open", busy: false },
      messages: state.messages,
    });
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes("/api/anychat/v1/")) return environmentFetch(input, init);
    if (init?.method === "POST") posted.push(JSON.parse(String(init.body)));
    const held = state.held;
    if (held !== null)
      return new Promise<Response>((resolve) => held.push(() => resolve(anychatPage())));
    return anychatPage();
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${CHAT_THREAD}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  return {
    posted,
    router,
    state,
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      vi.unstubAllGlobals();
      environment[Symbol.dispose]();
    },
  };
}

describe("an anychat Chat thread in ChatView", () => {
  it("shows anychat's conversation in native rows under T3's composer, which sends there", async () => {
    await using chat = await openChat();
    await expect.element(page.getByText("Hello from anychat, the deploy plan.")).toBeVisible();
    const bubble = page
      .getByText("Plan the deploy")
      .element()
      .closest("[data-user-message-bubble]");
    expect(bubble).not.toBeNull();
    // T3's own history for the thread is not shown.
    expect(document.body.textContent).not.toContain("Answer 0 for chat.");
    // The rows sit in the native list, inside the lane that the details card insets.
    const root = page
      .getByText("Hello from anychat, the deploy plan.")
      .element()
      .closest<HTMLElement>(".chat-content-lane");
    expect(root).not.toBeNull();

    const commandsBefore = dispatchedCommands().length;
    await userEvent.click(page.getByTestId("composer-editor"));
    await userEvent.keyboard("Ship it");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(chat.posted).toEqual([{ text: "Ship it", session_id: CHAT_THREAD }]),
    );
    expect(
      dispatchedCommands()
        .slice(commandsBefore)
        .filter((command) => command.type === "message.dispatch"),
    ).toEqual([]);
  });

  it("shows Working… while anychat is busy before T3 starts the run", async () => {
    await using _chat = await openChat();
    await expect.element(page.getByText("Hello from anychat, the deploy plan.")).toBeVisible();
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const indicator = () => document.querySelector("[data-chat-working-indicator]");
    expect(indicator()).toBeNull();
    await act(() => FakeEventSource.instances.at(-1)!.emit("busy", { busy: true }));
    await vi.waitFor(() => expect(indicator()?.textContent).toBe("Working…"));
    await act(() => FakeEventSource.instances.at(-1)!.emit("busy", { busy: false }));
    await vi.waitFor(() => expect(indicator()).toBeNull());
  });

  it("finds text in anychat's messages", async () => {
    await using _chat = await openChat();
    await expect.element(page.getByText("Hello from anychat, the deploy plan.")).toBeVisible();
    await act(() => openThreadFind(scopedThreadKey(chatRef)));
    const input = page.getByRole("searchbox", { name: "Find in thread" });
    await expect.element(input).toBeVisible();
    await userEvent.fill(input, "deploy");
    await expect.element(page.getByRole("search").getByText("1/2").first()).toBeInTheDocument();
    await page.getByRole("button", { name: "Next match" }).click();
    await expect.element(page.getByRole("search").getByText("2/2").first()).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Answer 0 for chat.");
  });

  it("has no Replies, even from a stale Chat mode setting or a restored tab", async () => {
    useRightPanelStore.getState().open(chatRef, "replies");
    await using _chat = await openChat({
      settings: { threadDisplayModes: { [CHAT_THREAD]: CHAT_REPLIES_DISPLAY_MODE.id } },
    });
    await expect.element(page.getByText("Hello from anychat, the deploy plan.")).toBeVisible();
    await vi.waitFor(() =>
      expect(
        selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          chatRef,
        ).surfaces.some((surface) => surface.kind === "replies"),
      ).toBe(false),
    );
    expect(page.getByRole("button", { name: "Reply", exact: true }).elements()).toEqual([]);
    expect(document.body.textContent).not.toContain("This thread is not in Chat mode.");
  });
  it("moves Find to a remaining match when the shown one leaves anychat's page", async () => {
    await using chat = await openChat();
    await expect.element(page.getByText("Hello from anychat, the deploy plan.")).toBeVisible();
    await act(() => openThreadFind(scopedThreadKey(chatRef)));
    await userEvent.fill(page.getByRole("searchbox", { name: "Find in thread" }), "deploy");
    await expect.element(page.getByRole("search").getByText("1/2").first()).toBeInTheDocument();
    await page.getByRole("button", { name: "Next match" }).click();
    await expect.element(page.getByRole("search").getByText("2/2").first()).toBeInTheDocument();
    chat.state.messages = MESSAGES.slice(0, 1);
    await act(() => FakeEventSource.instances.at(-1)!.emit("sync"));
    await expect
      .element(page.getByText("Hello from anychat, the deploy plan."))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole("search").getByText("1/1").first()).toBeInTheDocument();
    // The selection moves to the match that is left, not to the removed row.
    await vi.waitFor(() => {
      const active = [...(CSS.highlights.get("t3-thread-find-active") ?? [])];
      expect(active.map((range) => range.startContainer.textContent)).toEqual(["Plan the deploy"]);
    });
  });

  it("keeps the remembered rows, not T3's card alone, while a thread switched back to loads", async () => {
    await using chat = await openChat({}, [chatWithCard(), threadWithHistory("other", 1)]);
    const answer = page.getByText("Hello from anychat, the deploy plan.");
    const card = () => document.querySelector('[data-timeline-row-kind="html-render"]');
    await expect.element(answer).toBeVisible();
    await vi.waitFor(() => expect(card()).not.toBeNull());
    await act(() => FakeEventSource.instances.at(-1)!.emit("busy", { busy: true }));
    await expect.element(page.getByText("Working…")).toBeVisible();

    await chat.router.navigate({ to: `/${ENVIRONMENT_ID}/other` });
    await expect.element(page.getByText("Answer 0 for other.")).toBeVisible();
    chat.state.held = [];
    await chat.router.navigate({ to: `/${ENVIRONMENT_ID}/${CHAT_THREAD}` });
    await vi.waitFor(() => expect(chat.state.held?.length).toBeGreaterThan(0));
    await expect.element(answer).toBeVisible();
    expect(card()).not.toBeNull();
    // Returning resets loaded state: stale busy is gone while the fresh load is in flight.
    expect(page.getByText("Working…").elements()).toEqual([]);

    // Leaving again while the load still waits must find the same rows remembered.
    await chat.router.navigate({ to: `/${ENVIRONMENT_ID}/other` });
    await expect.element(page.getByText("Answer 0 for other.")).toBeVisible();
    await chat.router.navigate({ to: `/${ENVIRONMENT_ID}/${CHAT_THREAD}` });
    await expect.element(answer).toBeVisible();
    expect(page.getByText("Working…").elements()).toEqual([]);

    const held = chat.state.held ?? [];
    chat.state.held = null;
    await act(() => held.forEach((resolve) => resolve()));
    await expect.element(answer).toBeVisible();
    expect(card()).not.toBeNull();
  });
});
