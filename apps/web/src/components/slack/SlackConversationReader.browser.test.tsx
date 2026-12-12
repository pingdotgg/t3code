import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  SlackChannelId,
  SlackError,
  SlackSendUnconfirmed,
  SlackTeamId,
  SlackTs,
  SlackUserId,
  type SlackActivityState,
  type SlackConversation,
  type SlackConversationRef,
  type SlackMessage,
  type SlackPerson,
  type SlackRow,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";

type Result<A> = AsyncResult.AsyncResult<A, unknown>;

const state = vi.hoisted(() => ({
  canOperate: true,
  conversation: null as unknown,
  activity: null as unknown,
  atoms: null as null | { conversation: unknown; activity: unknown },
  read: null as unknown as ReturnType<typeof vi.fn>,
  markSeen: null as unknown as ReturnType<typeof vi.fn>,
  markUnseen: null as unknown as ReturnType<typeof vi.fn>,
  send: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock(import("~/state/slack"), async () => {
  const { Atom: A } = await import("effect/reactivity");
  const allowed = A.make(true).pipe(A.keepAlive);
  const denied = A.make(false).pipe(A.keepAlive);
  const permissionAtom = () => (state.canOperate ? allowed : denied);
  const conversation = A.make(() => state.conversation as Result<SlackConversation>).pipe(
    A.keepAlive,
  );
  const activity = A.make(() => state.activity as Result<SlackActivityState>).pipe(A.keepAlive);
  state.atoms = { conversation, activity };
  return {
    slackEnvironment: {
      activity: () => activity,
      conversation: () => conversation,
      markSeen: { label: "mark-seen", permissionAtom },
      markUnseen: { label: "mark-unseen", permissionAtom },
      refreshStatus: { label: "refresh-status", permissionAtom },
    } as never,
  };
});
vi.mock(import("./slackSend"), async () => {
  const { Atom: A } = await import("effect/reactivity");
  const allowed = A.make(true).pipe(A.keepAlive);
  const denied = A.make(false).pipe(A.keepAlive);
  return {
    sendSlackMessage: {
      label: "send-message",
      permissionAtom: () => (state.canOperate ? allowed : denied),
    } as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label: string }) =>
    command.label === "mark-seen"
      ? state.markSeen
      : command.label === "mark-unseen"
        ? state.markUnseen
        : command.label === "send-message"
          ? state.send
          : vi.fn()) as never,
}));
vi.mock(import("~/state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: (() => state.read) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettings: ((select?: (settings: unknown) => unknown) => {
    const settings = { timestampFormat: "24-hour" };
    return select ? select(settings) : settings;
  }) as never,
}));

import { SlackConversationReader } from "./SlackConversationReader";
import { SlackMessageRun } from "./SlackMessageRun";

const environmentId = EnvironmentId.make("environment");
const channelId = SlackChannelId.make("C0000000001");
const teamId = SlackTeamId.make("T0000000001");
const ts = (seconds: number) => SlackTs.make(`${1_700_000_000 + seconds}.000100`);
const channelRef: SlackConversationRef = { channelId };
const threadRef: SlackConversationRef = { channelId, threadTs: ts(1) };
const permalink = "https://example.slack.com/archives/C0000000001";

const message = (seconds: number, text = `Message ${seconds}`): SlackMessage => ({
  ts: ts(seconds),
  author: { id: SlackUserId.make("U0000000001"), name: "Ada Park", isBot: false },
  text,
  files: [],
});

const conversation = (overrides: Partial<SlackConversation> = {}): SlackConversation => ({
  ref: channelRef,
  conversation: { id: channelId, kind: "channel", name: "deploys", teamId },
  messages: [message(1), message(2), message(3), message(4)],
  unread: true,
  slackLastReadTs: ts(2),
  permalink,
  ...overrides,
});

const row = (overrides: Partial<SlackRow> = {}): SlackRow => ({
  key: `${channelId}@${ts(4)}`,
  ref: channelRef,
  conversation: { id: channelId, kind: "channel", name: "deploys", teamId },
  author: { name: "Ada Park", isBot: false },
  ts: ts(4),
  preview: "Message 4",
  unread: true,
  unreadCount: null,
  readable: true,
  permalink,
  ...overrides,
});

const userId = SlackUserId.make("U0000000002");

const activity = (
  rows: ReadonlyArray<SlackRow> = [],
  status: SlackActivityState["status"] = { _tag: "connected", userId, teamId },
): Result<SlackActivityState> =>
  AsyncResult.success({
    status,
    rows,
    listsVersion: { dms: 0, threads: 0, channels: 0 },
  });

const slackFailure = (reason: SlackError["reason"], retryAfterSeconds?: number) =>
  AsyncResult.failure<SlackConversation, unknown>(
    Cause.fail(
      new SlackError({
        reason,
        message: reason,
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      }),
    ),
  );

function setup(initial: Result<SlackConversation> = AsyncResult.success(conversation())) {
  state.canOperate = true;
  state.conversation = initial;
  state.activity = activity();
  state.read = vi.fn(async () => AsyncResult.success(conversation({ messages: [] })));
  state.markSeen = vi.fn(async () => AsyncResult.success(undefined));
  state.markUnseen = vi.fn(async () => AsyncResult.success(undefined));
  state.send = vi.fn(() => new Promise(() => {}));
  const registry = AtomRegistry.make();
  const atoms = state.atoms!;
  return {
    registry,
    setConversation: (next: Result<SlackConversation>) =>
      act(() => {
        state.conversation = next;
        registry.refresh(atoms.conversation as Atom.Atom<Result<SlackConversation>>);
      }),
    setActivity: (next: Result<SlackActivityState>) =>
      act(() => {
        state.activity = next;
        registry.refresh(atoms.activity as Atom.Atom<Result<SlackActivityState>>);
      }),
  };
}

function reader(
  registry: AtomRegistry.AtomRegistry,
  props: Partial<Parameters<typeof SlackConversationReader>[0]> = {},
) {
  return (
    <RegistryContext.Provider value={registry}>
      <SlackConversationReader
        environmentId={environmentId}
        conversation={channelRef}
        placement="panel"
        {...props}
      />
    </RegistryContext.Provider>
  );
}

const messageTexts = (container: HTMLElement) =>
  [...container.querySelectorAll("article")].map(
    (article) => article.querySelector(".chat-markdown")?.textContent,
  );

it("shows skeleton rows while loading, then the messages oldest first", async () => {
  const { registry, setConversation } = setup(AsyncResult.initial(true));
  await using screen = await render(reader(registry));
  expect(screen.container.querySelectorAll("[data-slot=skeleton]").length).toBeGreaterThan(0);
  expect(screen.container.querySelectorAll("article")).toHaveLength(0);

  await setConversation(
    AsyncResult.success(conversation({ messages: [message(3), message(1), message(2)] })),
  );
  await expect.element(screen.getByText("Message 3")).toBeVisible();
  expect(screen.container.querySelectorAll("[data-slot=skeleton]")).toHaveLength(0);
  expect(messageTexts(screen.container)).toEqual(["Message 1", "Message 2", "Message 3"]);
});

it.each([
  [1, "panel"],
  [0, "page"],
] as const)(
  "renders %i reconnecting banners in the %s placement, where the page list column owns the page one",
  async (banners, placement) => {
    const { registry } = setup();
    state.activity = activity([], { _tag: "reconnecting", userId, teamId });
    await using screen = await render(reader(registry, { placement }));
    await expect.element(screen.getByText("Message 4")).toBeVisible();
    expect(screen.getByText("Live updates paused. Reconnecting…").elements()).toHaveLength(banners);
  },
);

const headerRow = (heading: Element) => heading.parentElement!.parentElement!.parentElement!;

/** The theme's muted text colour, read from a probe so no colour value is hard-coded. */
function mutedColor() {
  const probe = document.createElement("span");
  probe.className = "text-muted-foreground";
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

const channelTopic = "<b>Deploy status</b> " + "updates ".repeat(17) + "end";
const topicSummary = { id: channelId, kind: "channel", name: "deploys", teamId } as const;

it("shows the full channel topic as one muted, truncated plain-text line below the page title", async () => {
  const { registry } = setup(
    AsyncResult.success(conversation({ conversation: { ...topicSummary, topic: channelTopic } })),
  );
  const container = document.createElement("div");
  container.className = "w-96";
  await using screen = await render(reader(registry, { placement: "page" }), { container });
  const heading = screen.getByRole("heading", { name: "#deploys" });
  const topic = screen.getByText(channelTopic, { exact: true });
  const topicElement = topic.element();
  const titleLine = heading.element().parentElement!;
  expect(titleLine.nextElementSibling).toBe(topicElement);
  expect(topicElement.childElementCount).toBe(0);
  const style = getComputedStyle(topicElement);
  expect(style.fontSize).toBe("12px");
  expect(style.color).toBe(mutedColor());
  expect(style.whiteSpace).toBe("nowrap");
  expect(style.textOverflow).toBe("ellipsis");
  expect(style.overflowX).toBe("hidden");
  expect(topicElement.scrollWidth).toBeGreaterThan(topicElement.clientWidth);
  expect(topicElement.hasAttribute("title")).toBe(false);
  await userEvent.hover(topicElement);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(channelTopic),
  );
});

it.each([320, 384, 520])(
  "keeps the page title and topic on screen in a %ipx reader beside the actions",
  async (width) => {
    const { registry } = setup(
      AsyncResult.success(conversation({ conversation: { ...topicSummary, topic: channelTopic } })),
    );
    const container = document.createElement("div");
    container.style.width = `${width}px`;
    await using screen = await render(reader(registry, { placement: "page" }), { container });
    const heading = screen.getByRole("heading", { name: "#deploys" }).element();
    const topic = screen.getByText(channelTopic, { exact: true }).element();
    expect(heading.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(topic.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(topic.scrollWidth).toBeGreaterThan(topic.clientWidth);
    const header = headerRow(heading);
    expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
  },
);

it("shows a one-character private channel topic in page placement", async () => {
  const { registry } = setup(
    AsyncResult.success(
      conversation({ conversation: { ...topicSummary, kind: "private-channel", topic: "?" } }),
    ),
  );
  await using screen = await render(reader(registry, { placement: "page" }));
  await userEvent.hover(screen.getByText("?", { exact: true }));
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe("?"),
  );
});

it.each([
  ["a page thread", "page", threadRef, { ...topicSummary, topic: channelTopic }, "#deploys"],
  ["a panel channel", "panel", channelRef, { ...topicSummary, topic: channelTopic }, "#deploys"],
  ["a page channel with no topic", "page", channelRef, topicSummary, "#deploys"],
  [
    "a page channel with an empty topic",
    "page",
    channelRef,
    { ...topicSummary, topic: "" },
    "#deploys",
  ],
] as const)("leaves no topic line for %s", async (_name, placement, ref, summary, heading) => {
  const { registry } = setup(AsyncResult.success(conversation({ ref, conversation: summary })));
  await using screen = await render(reader(registry, { placement, conversation: ref }));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  const header = headerRow(screen.getByRole("heading", { name: heading }).element());
  expect(header.nextElementSibling?.querySelectorAll("article")).toHaveLength(4);
});

it("takes the page topic from each loaded summary, ignoring the row topic while loading", async () => {
  const { registry, setConversation } = setup(AsyncResult.initial(true));
  await using screen = await render(
    reader(registry, {
      placement: "page",
      row: row({ conversation: { ...topicSummary, topic: "Row topic" } }),
    }),
  );
  const header = headerRow(screen.getByRole("heading", { name: "#deploys" }).element());
  expect(header.nextElementSibling?.querySelectorAll("[data-slot=skeleton]")).toHaveLength(9);
  await setConversation(
    AsyncResult.success(conversation({ conversation: { ...topicSummary, topic: channelTopic } })),
  );
  await expect.element(screen.getByText(channelTopic, { exact: true })).toBeVisible();
  const updated = AsyncResult.success(
    conversation({ conversation: { ...topicSummary, topic: "New topic" } }),
  );
  await setConversation(AsyncResult.waiting(updated));
  expect(header.nextElementSibling?.querySelectorAll("article")).toHaveLength(4);
  await setConversation(updated);
  await expect.element(screen.getByText(channelTopic, { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("New topic", { exact: true })).toBeVisible();
  await setConversation(AsyncResult.success(conversation()));
  expect(header.nextElementSibling?.querySelectorAll("article")).toHaveLength(4);
});

it.each([
  ["a Slack error", slackFailure("not-found"), "Can't show this here"],
  [
    "an unclassified failure",
    AsyncResult.failure<SlackConversation, unknown>(Cause.fail(new Error("offline"))),
    "Couldn't load this conversation",
  ],
] as const)("keeps the existing error state without a topic for %s", async (_name, error, text) => {
  const { registry } = setup(error);
  await using screen = await render(
    reader(registry, {
      placement: "page",
      row: row({ conversation: { ...topicSummary, topic: channelTopic } }),
    }),
  );
  const errorMessage = screen.getByText(text, { exact: true });
  await expect.element(errorMessage).toBeVisible();
  const header = headerRow(screen.getByRole("heading", { name: "#deploys" }).element());
  expect(header.nextElementSibling?.contains(errorMessage.element())).toBe(true);
});

it("renders Slack links as new-tab links and an unsafe URL as plain text", async () => {
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        messages: [
          message(1, "see <https://example.slack.com/docs|the docs> and <javascript:alert(1)|run>"),
        ],
      }),
    ),
  );
  await using screen = await render(reader(registry));
  const link = screen.getByRole("link", { name: "the docs" });
  await expect.element(link).toHaveAttribute("href", "https://example.slack.com/docs");
  await expect.element(link).toHaveAttribute("target", "_blank");
  await expect.element(link).toHaveAttribute("rel", "noopener noreferrer");
  await expect.element(screen.getByText("run", { exact: false })).toBeVisible();
  expect(screen.container.querySelector("a[href^='javascript']")).toBeNull();
});

it("names an unlabelled mention from the loaded authors and the viewer, and keeps an unknown id", async () => {
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        messages: [message(1, "<@U0000000001> and <@U0000000002> and <@U0000000009>")],
      }),
    ),
  );
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("@Ada Park and @you and @U0000000009")).toBeVisible();
});

it.each([
  ["panel", "javascript:alert(1)"],
  ["panel", "data:text/html,<b>x</b>"],
  ["page", "javascript:alert(1)"],
  ["page", "data:text/html,<b>x</b>"],
] as const)(
  "offers no Open in Slack link in the %s for the permalink %s",
  async (placement, unsafe) => {
    const { registry } = setup(AsyncResult.success(conversation({ permalink: unsafe })));
    await using screen = await render(reader(registry, { placement }));
    await expect.element(screen.getByText("Message 4")).toBeVisible();
    expect(screen.container.querySelector("a")).toBeNull();
  },
);

const newDivider = (screen: { container: HTMLElement }) =>
  screen.container.querySelector("[role=separator][aria-label='New messages']");

/** The text of the first message after the New divider. */
const firstAfterNew = (screen: { container: HTMLElement }) =>
  newDivider(screen)?.nextElementSibling?.querySelector(".chat-markdown")?.textContent;

it("marks the newest message seen once, and the New divider stays where it opened", async () => {
  const { registry, setConversation } = setup();
  await using screen = await render(reader(registry));
  await expect.element(screen.getByRole("separator", { name: "New messages" })).toBeVisible();
  expect(newDivider(screen)?.textContent).toBe("New");
  expect(state.markSeen).toHaveBeenCalledTimes(1);
  expect(state.markSeen).toHaveBeenCalledWith({
    environmentId,
    input: { channelId, ts: ts(4) },
  });
  expect(firstAfterNew(screen)).toBe("Message 3");

  await setConversation(AsyncResult.success(conversation({ seenTs: ts(4) })));
  await expect.element(screen.getByRole("separator", { name: "New messages" })).toBeVisible();
  expect(firstAfterNew(screen)).toBe("Message 3");
  expect(state.markSeen).toHaveBeenCalledTimes(1);
});

it("draws the New divider after the later of Slack's read marker and RuCode's seen marker", async () => {
  const { registry } = setup(
    AsyncResult.success(conversation({ slackLastReadTs: ts(1), seenTs: ts(3) })),
  );
  await using screen = await render(reader(registry));
  await expect.element(screen.getByRole("separator", { name: "New messages" })).toBeVisible();
  expect(firstAfterNew(screen)).toBe("Message 4");
  expect(state.markSeen).toHaveBeenCalledWith({ environmentId, input: { channelId, ts: ts(4) } });
});

it("shows no New divider when the newest message is read", async () => {
  const { registry } = setup(AsyncResult.success(conversation({ slackLastReadTs: ts(4) })));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(newDivider(screen)).toBeNull();
});

it.each([
  ["a read marker older than every loaded message", { slackLastReadTs: ts(0) }],
  ["no read marker at all", { slackLastReadTs: undefined }],
] as const)("puts the New divider before the first message for %s", async (_name, markers) => {
  const { registry } = setup(AsyncResult.success(conversation(markers)));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByRole("separator", { name: "New messages" })).toBeVisible();
  expect(firstAfterNew(screen)).toBe("Message 1");
});

it("does not mark seen when the newest message is already seen", async () => {
  const { registry } = setup(AsyncResult.success(conversation({ seenTs: ts(4) })));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(state.markSeen).not.toHaveBeenCalled();
});

it("never marks seen and hides Mark as unread under a read-only grant", async () => {
  const { registry } = setup();
  state.canOperate = false;
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(state.markSeen).not.toHaveBeenCalled();
  expect(screen.container.querySelector("[aria-label='Mark as unread']")).toBeNull();
});

it("marks the conversation unread and returns to the list in the panel", async () => {
  const { registry } = setup();
  const onBack = vi.fn();
  await using screen = await render(reader(registry, { onBack }));
  await userEvent.click(screen.getByRole("button", { name: "Mark as unread" }));
  expect(state.markUnseen).toHaveBeenCalledWith({ environmentId, input: channelRef });
  expect(onBack).toHaveBeenCalledTimes(1);
});

it("hides Mark as unread when Slack has already read the newest message", async () => {
  const { registry } = setup(AsyncResult.success(conversation({ slackLastReadTs: ts(4) })));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(screen.container.querySelector("[aria-label='Mark as unread']")).toBeNull();
});

it("keeps the conversation on screen when marking seen fails, and writes it again when the window refocuses", async () => {
  const { registry } = setup();
  state.markSeen = vi
    .fn()
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))))
    .mockResolvedValue(AsyncResult.success(undefined));
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(state.markSeen).toHaveBeenCalledTimes(1);
  expect(messageTexts(screen.container)).toHaveLength(4);

  await act(() => window.dispatchEvent(new Event("focus")));
  expect(state.markSeen).toHaveBeenCalledTimes(2);
  expect(state.markSeen).toHaveBeenLastCalledWith({
    environmentId,
    input: { channelId, ts: ts(4) },
  });
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(state.markSeen).toHaveBeenCalledTimes(2);
});

it("calls back on Esc", async () => {
  const { registry } = setup();
  const onBack = vi.fn();
  await using screen = await render(reader(registry, { onBack }));
  await userEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(onBack).toHaveBeenCalledTimes(1);
  screen.getByRole("button", { name: "Mark as unread" }).element().focus();
  await userEvent.keyboard("{Escape}");
  expect(onBack).toHaveBeenCalledTimes(2);
});

it("shows an empty conversation with Open in Slack", async () => {
  const { registry, setConversation } = setup(AsyncResult.initial(false));
  await using screen = await render(reader(registry));
  using _timers = fakeTimers();
  await setConversation(AsyncResult.initial(true));
  await act(() => vi.advanceTimersByTime(29_999));
  await setConversation(AsyncResult.success(conversation({ messages: [] })));
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(screen.getByText("No messages yet")).toBeVisible();
  expect(screen.container.querySelectorAll("[data-slot=skeleton], article")).toHaveLength(0);
  await expect
    .element(screen.getByText("Slack is busy. Try again in a moment."))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("link", { name: "Open in Slack" }).last())
    .toHaveAttribute("href", permalink);
  expect(state.markSeen).not.toHaveBeenCalled();
});

it("shows Can't show this here with only Open in Slack when the read is not found", async () => {
  const { registry } = setup(slackFailure("not-found"));
  await using screen = await render(reader(registry, { row: row({ readable: false }) }));
  await expect.element(screen.getByText("Can't show this here")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open in Slack" }).last())
    .toHaveAttribute("href", permalink);
  expect(
    [...screen.container.querySelectorAll("button")].map((button) => button.textContent),
  ).toEqual([]);
});

it("links Not found to Slack from the status's team when no row is known", async () => {
  const { registry } = setup(slackFailure("not-found"));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Can't show this here")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open in Slack" }).last())
    .toHaveAttribute("href", `https://app.slack.com/client/${teamId}/${channelId}`);
});

it("shows the wait for a rate limit, and Try again settles on the messages", async () => {
  const { registry, setConversation } = setup(AsyncResult.initial(false));
  await using screen = await render(reader(registry));
  using _timers = fakeTimers();
  await setConversation(AsyncResult.initial(true));
  await act(() => vi.advanceTimersByTime(29_999));
  await setConversation(slackFailure("rate-limited", 12));
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(screen.getByText("Slack is busy. Try again in 12 seconds.")).toBeVisible();
  expect(screen.container.querySelectorAll("[data-slot=skeleton]")).toHaveLength(0);
  state.conversation = AsyncResult.success(conversation());
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
});

it("shows an enabled Try again at the deadline and gives each retry 30 seconds", async () => {
  const { registry, setConversation } = setup(AsyncResult.initial(false));
  await using screen = await render(reader(registry));
  using _timers = fakeTimers();
  using refresh = vi.spyOn(registry, "refresh");
  const busy = screen.getByText("Slack is busy. Try again in a moment.", { exact: true });
  const retry = screen.getByRole("button", { name: "Try again" });
  const skeletons = () => screen.container.querySelectorAll("[data-slot=skeleton]");

  await setConversation(AsyncResult.initial(true));
  refresh.mockClear();
  expect(skeletons()).toHaveLength(9);
  await act(() => vi.advanceTimersByTime(29_999));
  expect(skeletons()).toHaveLength(9);
  await expect.element(busy).not.toBeInTheDocument();

  await act(() => vi.advanceTimersByTime(1));
  await expect.element(busy).toBeVisible();
  await expect.element(retry).toBeEnabled();
  expect(skeletons()).toHaveLength(0);
  expect(refresh).not.toHaveBeenCalled();

  await act(() => vi.advanceTimersByTime(1));
  await clickWithFakeTimers(retry);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(state.atoms!.conversation);
  expect(skeletons()).toHaveLength(9);
  await expect.element(busy).not.toBeInTheDocument();
  await expect.element(retry).not.toBeInTheDocument();

  await act(() => vi.advanceTimersByTime(29_999));
  expect(skeletons()).toHaveLength(9);
  await expect.element(busy).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTime(1));
  await expect.element(busy).toBeVisible();
  await expect.element(retry).toBeEnabled();
  expect(skeletons()).toHaveLength(0);

  await setConversation(AsyncResult.success(conversation()));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(messageTexts(screen.container)).toEqual([
    "Message 1",
    "Message 2",
    "Message 3",
    "Message 4",
  ]);
  await expect.element(busy).not.toBeInTheDocument();
});

it("keeps an unanswered read in the busy state until late messages arrive", async () => {
  const { registry, setConversation } = setup(AsyncResult.initial(true));
  await using screen = await render(null);
  using _timers = fakeTimers();
  using refresh = vi.spyOn(registry, "refresh");
  const busy = screen.getByText("Slack is busy. Try again in a moment.", { exact: true });
  const retry = screen.getByRole("button", { name: "Try again" });

  await screen.rerender(reader(registry, { placement: "page" }));
  await act(() => vi.advanceTimersByTime(30_001));
  await expect.element(busy).toBeVisible();
  await act(() => vi.advanceTimersByTime(60_000));
  await expect.element(busy).toBeVisible();
  await expect.element(retry).toBeEnabled();
  expect(screen.container.querySelectorAll("[data-slot=skeleton]")).toHaveLength(0);
  expect(refresh).not.toHaveBeenCalled();

  await setConversation(AsyncResult.success(conversation({ messages: [message(1)] })));
  await expect.element(screen.getByText("Message 1")).toBeVisible();
  await expect.element(busy).not.toBeInTheDocument();
  await expect.element(retry).not.toBeInTheDocument();
});

it.each(["settlement", "unmount"] as const)("clears the pending deadline on %s", async (end) => {
  const { registry, setConversation } = setup(AsyncResult.initial(false));
  await using screen = await render(reader(registry, { conversation: threadRef }));
  using _timers = fakeTimers();
  await setConversation(AsyncResult.initial(true));
  expect(vi.getTimerCount()).toBe(1);

  if (end === "settlement") {
    await setConversation(slackFailure("not-found"));
  } else {
    await screen.unmount();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["unavailable", "failed"] as const)(
  "shows Couldn't load for %s, and Try again settles on the same error",
  async (reason) => {
    const { registry, setConversation } = setup(slackFailure(reason));
    await using screen = await render(reader(registry));
    await expect.element(screen.getByText("Couldn't load this conversation")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await expect.element(screen.getByText("Couldn't load this conversation")).toBeVisible();
    const retry = screen.getByRole("button", { name: "Try again" });
    await expect.element(retry).toBeEnabled();

    using _timers = fakeTimers();
    await setConversation(AsyncResult.waiting(slackFailure(reason)));
    await expect.element(retry).toBeDisabled();
    await act(() => vi.advanceTimersByTime(29_999));
    await expect.element(retry).toBeDisabled();
    await act(() => vi.advanceTimersByTime(1));
    await expect.element(retry).toBeEnabled();
    await expect.element(screen.getByText("Couldn't load this conversation")).toBeVisible();
  },
);

it.each([
  ["unavailable", "Slack can't be reached right now."],
  ["missing-scope", "Slack hasn't given RuCode access to read this conversation."],
  ["failed", null],
] as const)("gives the reason a %s read failed, with Try again", async (reason, description) => {
  const { registry } = setup(slackFailure(reason));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Couldn't load this conversation")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  const descriptions = [
    "Slack can't be reached right now.",
    "Slack hasn't given RuCode access to read this conversation.",
  ];
  for (const text of descriptions) {
    const shown = screen.getByText(text, { exact: true });
    if (text === description) await expect.element(shown).toBeVisible();
    else await expect.element(shown).not.toBeInTheDocument();
  }
});

it.each([
  ["missing-tool", "Install the MCP gateway CLI"],
  ["unauthenticated", "mcp-gateway auth login"],
] as const)("shows the not-connected view for %s", async (reason, sentence) => {
  const { registry } = setup(slackFailure(reason));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText(sentence, { exact: false })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Connect Slack" })).toBeVisible();
});

it("prepends earlier messages without duplicating any", async () => {
  const { registry } = setup(
    AsyncResult.success(conversation({ messages: [message(3), message(4)], nextCursor: "c1" })),
  );
  state.read = vi.fn(async () =>
    AsyncResult.success(conversation({ messages: [message(1), message(2), message(3)] })),
  );
  await using screen = await render(reader(registry));
  await userEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
  await expect.element(screen.getByText("Message 1")).toBeVisible();
  expect(state.read).toHaveBeenCalledWith({
    environmentId,
    input: { channelId, limit: 50, cursor: "c1" },
  });
  expect(messageTexts(screen.container)).toEqual([
    "Message 1",
    "Message 2",
    "Message 3",
    "Message 4",
  ]);
  expect(screen.container.querySelector("button[disabled]:not(form button)")).toBeNull();
  await expect.element(screen.getByText("Show earlier messages")).not.toBeInTheDocument();
});

it("offers more replies at the bottom of a thread", async () => {
  const { registry } = setup(
    AsyncResult.success(
      conversation({ ref: threadRef, messages: [message(1), message(2)], nextCursor: "c1" }),
    ),
  );
  state.read = vi.fn(async () =>
    AsyncResult.success(conversation({ ref: threadRef, messages: [message(2), message(3)] })),
  );
  await using screen = await render(reader(registry, { conversation: threadRef }));
  await userEvent.click(screen.getByRole("button", { name: "Show more replies" }));
  await expect.element(screen.getByText("Message 3")).toBeVisible();
  expect(messageTexts(screen.container)).toEqual(["Message 1", "Message 2", "Message 3"]);
});

it("fetches newer channel messages every 30 seconds while the window is focused", async () => {
  const { registry } = setup();
  using _timers = fakeTimers();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  await act(() => vi.advanceTimersByTime(29_999));
  expect(state.read).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(1));
  expect(state.read).toHaveBeenCalledWith({
    environmentId,
    input: { channelId, limit: 50, after: ts(4) },
  });
});

it("runs no refresh timer while the window is not focused", async () => {
  const { registry } = setup();
  using _timers = fakeTimers();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(vi.getTimerCount()).toBe(0);
  await act(() => vi.advanceTimersByTime(60_000));
  expect(state.read).not.toHaveBeenCalled();
});

it("stops the refresh timer when the window loses focus, and restarts it on focus", async () => {
  const { registry } = setup();
  using _timers = fakeTimers();
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  focus.mockReturnValue(false);
  await act(() => window.dispatchEvent(new Event("blur")));
  await act(() => vi.advanceTimersByTime(60_000));
  expect(state.read).not.toHaveBeenCalled();

  focus.mockReturnValue(true);
  await act(() => window.dispatchEvent(new Event("focus")));
  await act(() => vi.advanceTimersByTime(30_000));
  expect(state.read).toHaveBeenCalledTimes(1);
});

it("does not poll a thread", async () => {
  const { registry } = setup(AsyncResult.success(conversation({ ref: threadRef })));
  using _timers = fakeTimers();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(reader(registry, { conversation: threadRef }));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  await act(() => vi.advanceTimersByTime(60_000));
  expect(state.read).not.toHaveBeenCalled();
});

it("fetches newer messages once when an Activity row for it arrives", async () => {
  const { registry, setActivity } = setup();
  state.read = vi.fn(async () => AsyncResult.success(conversation({ messages: [message(5)] })));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(state.read).not.toHaveBeenCalled();

  await setActivity(activity([row({ ts: ts(4) })]));
  expect(state.read).not.toHaveBeenCalled();

  await setActivity(activity([row({ ts: ts(5) })]));
  await expect.element(screen.getByText("Message 5")).toBeVisible();
  expect(state.read).toHaveBeenCalledTimes(1);
  expect(state.read).toHaveBeenCalledWith({
    environmentId,
    input: { channelId, limit: 50, after: ts(4) },
  });
  await setActivity(activity([row({ ts: ts(5) })]));
  expect(state.read).toHaveBeenCalledTimes(1);
});

it("ignores an Activity row for another conversation", async () => {
  const { registry, setActivity } = setup();
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  await setActivity(activity([row({ ref: threadRef, ts: ts(9) })]));
  expect(state.read).not.toHaveBeenCalled();
});

it("fetches once more when Activity rows arrive during a read, and then stops", async () => {
  const { registry, setActivity } = setup(AsyncResult.success(conversation({ ref: threadRef })));
  const firstRead = Promise.withResolvers<Result<SlackConversation>>();
  state.read = vi
    .fn()
    .mockReturnValueOnce(firstRead.promise)
    .mockResolvedValue(AsyncResult.success(conversation({ messages: [message(6)] })));
  await using screen = await render(reader(registry, { conversation: threadRef }));
  await expect.element(screen.getByText("Message 4")).toBeVisible();

  await setActivity(activity([row({ ref: threadRef, ts: ts(5) })]));
  await setActivity(activity([row({ ref: threadRef, ts: ts(6) })]));
  await setActivity(activity([row({ ref: threadRef, ts: ts(7) })]));
  expect(state.read).toHaveBeenCalledTimes(1);

  await act(() => firstRead.resolve(AsyncResult.success(conversation({ messages: [message(5)] }))));
  await expect.element(screen.getByText("Message 6")).toBeVisible();
  expect(state.read).toHaveBeenCalledTimes(2);
  expect(state.read).toHaveBeenLastCalledWith({
    environmentId,
    input: { ...threadRef, limit: 50, after: ts(5) },
  });

  await setActivity(activity([row({ ref: threadRef, ts: ts(7) })]));
  expect(state.read).toHaveBeenCalledTimes(2);
});

it("reads an empty conversation when its Activity row arrives", async () => {
  const { registry, setActivity } = setup(
    AsyncResult.success(conversation({ ref: threadRef, messages: [] })),
  );
  await using screen = await render(reader(registry, { conversation: threadRef }));
  await expect.element(screen.getByText("No messages yet")).toBeVisible();

  state.conversation = AsyncResult.success(
    conversation({ ref: threadRef, messages: [message(2)] }),
  );
  await setActivity(activity([row({ ref: threadRef, ts: ts(2) })]));
  await expect.element(screen.getByText("Message 2")).toBeVisible();
});

it.each([
  ["environment", { environmentId: EnvironmentId.make("other-environment") }],
  ["conversation", { conversation: threadRef }],
] as const)("drops a read still in flight when the %s changes", async (_name, next) => {
  const { registry } = setup(
    AsyncResult.success(conversation({ messages: [message(3), message(4)], nextCursor: "c1" })),
  );
  const pending = Promise.withResolvers<Result<SlackConversation>>();
  state.read = vi.fn().mockReturnValue(pending.promise);
  await using screen = await render(reader(registry));
  await userEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
  expect(state.read).toHaveBeenCalledTimes(1);

  await screen.rerender(reader(registry, next));
  await act(() =>
    pending.resolve(AsyncResult.success(conversation({ messages: [message(1), message(2)] }))),
  );
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(messageTexts(screen.container)).toEqual(["Message 3", "Message 4"]);
});

it("keeps reading newer pages until the cursor ends", async () => {
  const { registry, setActivity } = setup();
  state.read = vi
    .fn()
    .mockResolvedValueOnce(
      AsyncResult.success(conversation({ messages: [message(5)], nextCursor: "n1" })),
    )
    .mockResolvedValueOnce(AsyncResult.success(conversation({ messages: [message(6)] })));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();

  await setActivity(activity([row({ ts: ts(6) })]));
  await expect.element(screen.getByText("Message 6")).toBeVisible();
  expect(messageTexts(screen.container).slice(-2)).toEqual(["Message 5", "Message 6"]);
  expect(state.read).toHaveBeenCalledTimes(2);
  expect(state.read).toHaveBeenNthCalledWith(1, {
    environmentId,
    input: { channelId, limit: 50, after: ts(4) },
  });
  expect(state.read).toHaveBeenNthCalledWith(2, {
    environmentId,
    input: { channelId, limit: 50, after: ts(4), cursor: "n1" },
  });
});

it("keeps reading past five newer pages until the cursor ends", async () => {
  const { registry, setActivity } = setup();
  state.read = vi.fn();
  for (let page = 5; page <= 10; page += 1) {
    state.read.mockResolvedValueOnce(
      AsyncResult.success(
        conversation({
          messages: [message(page)],
          ...(page < 10 ? { nextCursor: `n${page}` } : {}),
        }),
      ),
    );
  }
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();

  await setActivity(activity([row({ ts: ts(10) })]));
  await expect.element(screen.getByText("Message 10")).toBeVisible();
  expect(messageTexts(screen.container).slice(-6)).toEqual([
    "Message 5",
    "Message 6",
    "Message 7",
    "Message 8",
    "Message 9",
    "Message 10",
  ]);
  expect(state.read).toHaveBeenCalledTimes(6);
  expect(state.read).toHaveBeenLastCalledWith({
    environmentId,
    input: { channelId, limit: 50, after: ts(4), cursor: "n9" },
  });
});

it("stops when the server repeats a cursor", async () => {
  const { registry, setActivity } = setup();
  state.read = vi.fn(async () =>
    AsyncResult.success(conversation({ messages: [message(5)], nextCursor: "more" })),
  );
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();

  await setActivity(activity([row({ ts: ts(9) })]));
  await expect.element(screen.getByText("Message 5")).toBeVisible();
  await act(() => Promise.resolve());
  expect(state.read).toHaveBeenCalledTimes(2);
});

it("retries a failed Activity read for the same row when the window refocuses", async () => {
  const { registry, setActivity } = setup(AsyncResult.success(conversation({ ref: threadRef })));
  const firstRead = Promise.withResolvers<Result<SlackConversation>>();
  state.read = vi
    .fn()
    .mockReturnValueOnce(firstRead.promise)
    .mockResolvedValue(AsyncResult.success(conversation({ messages: [message(5)] })));
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(reader(registry, { conversation: threadRef }));
  await expect.element(screen.getByText("Message 4")).toBeVisible();

  await setActivity(activity([row({ ref: threadRef, ts: ts(5) })]));
  await act(() => firstRead.resolve(AsyncResult.failure(Cause.fail(new Error("offline")))));
  await act(() => Promise.resolve());
  expect(state.read).toHaveBeenCalledTimes(1);

  await act(() => window.dispatchEvent(new Event("focus")));
  await expect.element(screen.getByText("Message 5")).toBeVisible();
  expect(state.read).toHaveBeenCalledTimes(2);
  expect(state.read).toHaveBeenLastCalledWith({
    environmentId,
    input: { ...threadRef, limit: 50, after: ts(4) },
  });

  await act(() => window.dispatchEvent(new Event("focus")));
  expect(state.read).toHaveBeenCalledTimes(2);
});

it("resumes a newer read at its failed page when the window refocuses, leaving no gap", async () => {
  const { registry, setActivity } = setup();
  state.read = vi
    .fn()
    .mockResolvedValueOnce(
      AsyncResult.success(conversation({ messages: [message(6)], nextCursor: "n1" })),
    )
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))))
    .mockResolvedValueOnce(AsyncResult.success(conversation({ messages: [message(5)] })));
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();

  await setActivity(activity([row({ ts: ts(6) })]));
  await expect.element(screen.getByText("Message 6")).toBeVisible();
  await act(() => Promise.resolve());
  expect(state.read).toHaveBeenCalledTimes(2);

  await act(() => window.dispatchEvent(new Event("focus")));
  await expect.element(screen.getByText("Message 5")).toBeVisible();
  expect(state.read).toHaveBeenCalledTimes(3);
  expect(state.read).toHaveBeenLastCalledWith({
    environmentId,
    input: { channelId, limit: 50, after: ts(4), cursor: "n1" },
  });
  expect(messageTexts(screen.container).slice(-3)).toEqual(["Message 4", "Message 5", "Message 6"]);
});

const ada: SlackPerson = { id: SlackUserId.make("U0000000001"), name: "Ada Park", isBot: false };
const ben: SlackPerson = { id: SlackUserId.make("U0000000003"), name: "Ben Ito", isBot: false };
const viewer: SlackPerson = { id: userId, name: "Me Myself", isBot: false };
const tsAtMs = (ms: number) => SlackTs.make(`${Math.floor(ms / 1000)}.000100`);
const FIXED_NOW = Date.parse("2026-12-11T15:00:00Z");
const by = (person: SlackPerson, seconds: number, extra: Partial<SlackMessage> = {}) => ({
  ...message(seconds),
  author: person,
  ...extra,
});
const runs = (container: HTMLElement) => [...container.querySelectorAll("[data-slack-run]")];

it("shows one person's messages less than five minutes apart as one run under one photo, name and time", async () => {
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        slackLastReadTs: ts(400),
        messages: [message(1), message(60), message(299), by(ben, 300), message(310), message(611)],
      }),
    ),
  );
  await using screen = await render(reader(registry, { placement: "page" }));
  await expect.element(screen.getByText("Message 611")).toBeVisible();

  const shown = runs(screen.container);
  expect(shown.map((run) => run.querySelectorAll("article").length)).toEqual([3, 1, 1, 1]);
  expect(shown.map((run) => run.querySelectorAll("[data-person-avatar]").length)).toEqual([
    1, 1, 1, 1,
  ]);
  const photo = shown[0]!.querySelector("[data-person-avatar]")!.getBoundingClientRect();
  expect([photo.width, photo.height]).toEqual([32, 32]);
  expect(screen.getByText("Ada Park", { exact: true }).elements()).toHaveLength(3);
  expect(screen.getByText("Ben Ito", { exact: true }).elements()).toHaveLength(1);

  const name = screen.getByText("Ada Park", { exact: true }).first().element();
  expect(getComputedStyle(name).fontWeight).toBe("500");
  const time = name.parentElement!.querySelector("time")!;
  expect(getComputedStyle(time).fontSize).toBe("12px");
  expect(getComputedStyle(time).color).toBe(mutedColor());
  const continuation = shown[0]!.querySelectorAll("article")[1]!;
  expect(continuation.querySelector("[data-person-avatar]")).toBeNull();
  expect(continuation.textContent).not.toContain("Ada Park");
});

it("puts the page's messages in the chat's centred reading column and keeps the panel narrow", async () => {
  const { registry } = setup();
  await using screen = await render(reader(registry, { placement: "page" }));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(screen.container.querySelector(".chat-content-lane article")).not.toBeNull();

  await screen.rerender(reader(registry, { placement: "panel" }));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(screen.container.querySelector(".chat-content-lane")).toBeNull();
});

it("shows a day divider for each local day, naming today", async () => {
  using _clock = fakeTimers();
  vi.setSystemTime(FIXED_NOW);
  const now = FIXED_NOW;
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        slackLastReadTs: tsAtMs(now),
        messages: [
          { ...message(1, "Older"), ts: tsAtMs(Date.parse("2023-11-13T12:00:00Z")) },
          { ...message(2, "Old"), ts: tsAtMs(Date.parse("2023-11-14T12:00:00Z")) },
          { ...message(3, "Now"), ts: tsAtMs(now) },
        ],
      }),
    ),
  );
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Now")).toBeVisible();
  const labels = [...screen.container.querySelectorAll("[role=separator]")].map((divider) =>
    divider.getAttribute("aria-label"),
  );
  expect(labels).toHaveLength(3);
  expect(labels[0]).toContain("November 13");
  expect(labels[0]).toContain("2023");
  expect(labels[1]).toContain("November 14");
  expect(labels[2]).toBe("Today");
  await expect.element(screen.getByText("Today", { exact: true })).toBeVisible();
});

it("shows each reaction with its count, marks the user's own, and names an unknown one :name:", async () => {
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        messages: [
          message(1, "Shipped"),
          {
            ...message(2, "Reacted to"),
            reactions: [
              { name: "thumbsup", count: 3, mine: true },
              { name: "raised_hands::skin-tone-3", count: 2, mine: false },
              { name: "partyparrot", count: 1, mine: false },
            ],
          },
        ],
      }),
    ),
  );
  await using screen = await render(reader(registry));
  const mine = screen.getByRole("listitem", { name: "👍 3, You reacted", exact: true });
  const theirs = screen.getByRole("listitem", { name: "🙌 2", exact: true });
  const unknown = screen.getByRole("listitem", { name: ":partyparrot: 1", exact: true });
  await expect.element(mine).toBeVisible();
  await expect.element(theirs).toBeVisible();
  await expect.element(unknown).toBeVisible();
  expect(unknown.element().textContent).toBe(":partyparrot:1");
  expect(getComputedStyle(mine.element()).borderColor).not.toBe(
    getComputedStyle(theirs.element()).borderColor,
  );
  const reactionList = screen.getByRole("list", { name: "Reactions" }).element();
  expect(reactionList.closest("article")?.textContent).toContain("Reacted to");
  expect(screen.getByRole("list", { name: "Reactions" }).elements()).toHaveLength(1);
});

const replyPeople: ReadonlyArray<SlackPerson> = [
  ben,
  { id: SlackUserId.make("U0000000004"), name: "Cleo Diaz", isBot: false },
  { id: SlackUserId.make("U0000000005"), name: "Dev Rao", isBot: false },
  { id: SlackUserId.make("U0000000006"), name: "Eli Ford", isBot: false },
];

const threadParent = (replyCount: number, extra: Partial<SlackMessage> = {}) => ({
  ...message(1, "Parent"),
  replyCount,
  latestReplyTs: tsAtMs(FIXED_NOW - 12 * 60_000),
  replyPeople,
  ...extra,
});

it("summarises a thread parent's replies with the time since the last reply", async () => {
  using _clock = fakeTimers();
  vi.setSystemTime(FIXED_NOW);
  const { registry } = setup(AsyncResult.success(conversation({ messages: [threadParent(3)] })));
  await using screen = await render(reader(registry));
  await expect
    .element(screen.getByRole("button", { name: "3 replies · Last reply 12m ago", exact: true }))
    .toBeVisible();
});

it("shows a thread parent's reply photos and summary, and opens the thread in the panel", async () => {
  const { registry } = setup(
    AsyncResult.success(conversation({ messages: [threadParent(3), message(2)] })),
  );
  const onBack = vi.fn();
  await using screen = await render(reader(registry, { onBack }));
  const summary = screen.getByRole("button", { name: /^3 replies · Last reply / });
  await expect.element(summary).toBeVisible();
  expect(summary.element().querySelectorAll("[data-person-avatar]")).toHaveLength(3);

  await summary.click();
  await expect.element(screen.getByText("Thread", { exact: true })).toBeVisible();
  expect(screen.getByRole("button", { name: /repl(y|ies) ·/ }).elements()).toHaveLength(0);

  await screen.getByRole("button", { name: "Back" }).click();
  await expect.element(summary).toBeVisible();
  await expect.element(screen.getByText("Thread", { exact: true })).not.toBeInTheDocument();
  expect(onBack).not.toHaveBeenCalled();

  await summary.click();
  await act(() => screen.getByRole("button", { name: "Back" }).element().focus());
  await userEvent.keyboard("{Escape}");
  await expect.element(summary).toBeVisible();
  expect(onBack).not.toHaveBeenCalled();
});

it("names a single reply in the summary and leaves out an unknown last reply time", async () => {
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        messages: [threadParent(1, { latestReplyTs: undefined, replyPeople: [ben] })],
      }),
    ),
  );
  await using screen = await render(reader(registry));
  const summary = screen.getByRole("button", { name: "1 reply", exact: true });
  await expect.element(summary).toBeVisible();
  expect(summary.element().querySelectorAll("[data-person-avatar]")).toHaveLength(1);
});

it("opens a thread from the page by moving to its address", async () => {
  const { registry } = setup(AsyncResult.success(conversation({ messages: [threadParent(2)] })));
  await using screen = await render(reader(registry, { placement: "page" }), {
    router: `/slack?channel=${channelId}`,
  });
  await screen.getByRole("button", { name: /^2 replies/ }).click();
  await vi.waitFor(() =>
    expect(screen.router!.state.location.search).toMatchObject({
      channel: channelId,
      thread: ts(1),
    }),
  );
});

it("shows no thread summary or Reply in thread inside a thread", async () => {
  const { registry } = setup(
    AsyncResult.success(conversation({ ref: threadRef, messages: [threadParent(2), message(2)] })),
  );
  await using screen = await render(reader(registry, { conversation: threadRef }));
  await expect.element(screen.getByText("Parent")).toBeVisible();
  expect(screen.getByRole("button", { name: /^2 replies/ }).elements()).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Reply in thread" }).elements()).toHaveLength(0);
});

it("offers Reply in thread, Copy link and Mention in composer when a message is hovered or focused", async () => {
  const { registry } = setup(
    AsyncResult.success(conversation({ messages: [message(1), message(2)] })),
  );
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await using screen = await render(reader(registry));
  const first = screen.getByRole("article").first();
  const reply = first.getByRole("button", { name: "Reply in thread" });
  const copy = first.getByRole("button", { name: "Copy link" });
  await expect.element(first.getByRole("button", { name: "Mention in composer" })).toBeVisible();
  const bar = reply.element().parentElement!;
  expect(bar.contains(copy.element())).toBe(true);
  expect(getComputedStyle(bar).opacity).toBe("0");

  await userEvent.hover(first);
  expect(getComputedStyle(bar).opacity).toBe("1");
  await userEvent.unhover(first);
  expect(getComputedStyle(bar).opacity).toBe("0");
  await act(() => copy.element().focus());
  expect(getComputedStyle(bar).opacity).toBe("1");

  await copy.click();
  await vi.waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      "https://slack.com/archives/C0000000001/p1700000001000100",
    ),
  );

  await reply.click();
  await expect.element(screen.getByText("Thread", { exact: true })).toBeVisible();
});

it("shows a direct message's photo, name and a muted Direct message label, with icon actions", async () => {
  const photo = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E";
  const amara: SlackPerson = {
    id: SlackUserId.make("U0000000007"),
    name: "Amara Okafor",
    isBot: false,
    avatarUrl: photo,
  };
  const dmId = SlackChannelId.make("D0000000001");
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        ref: { channelId: dmId },
        conversation: { id: dmId, kind: "dm", name: "Amara Okafor", teamId },
        messages: [by(viewer, 1), by(amara, 2)],
        slackLastReadTs: ts(1),
      }),
    ),
  );
  await using screen = await render(
    reader(registry, { placement: "page", conversation: { channelId: dmId } }),
  );
  const heading = screen.getByRole("heading", { name: "Amara Okafor" });
  await expect.element(heading).toBeVisible();
  expect(getComputedStyle(heading.element()).fontWeight).toBe("500");
  const header = headerRow(heading.element());
  const label = screen.getByText("Direct message", { exact: true }).element();
  expect(header.contains(label)).toBe(true);
  expect(getComputedStyle(label).color).toBe(mutedColor());
  expect(header.querySelector("[data-person-avatar] img")?.getAttribute("src")).toBe(photo);

  const actions = [
    screen.getByRole("button", { name: "Mention in composer" }).first(),
    screen.getByRole("link", { name: "Open in Slack" }),
    screen.getByRole("button", { name: "More actions" }),
  ];
  for (const action of actions) {
    expect(header.contains(action.element())).toBe(true);
    expect(action.element().textContent).toBe("");
  }
  await actions[2]!.click();
  await expect.element(page.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Mark as unread" }).click();
  expect(state.markUnseen).toHaveBeenCalledWith({ environmentId, input: { channelId: dmId } });
});

it("labels a group message muted beside its title", async () => {
  const groupId = SlackChannelId.make("G0000000001");
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        ref: { channelId: groupId },
        conversation: { id: groupId, kind: "group-dm", name: "Ada, Ben", teamId },
        messages: [message(1), by(ben, 2)],
      }),
    ),
  );
  await using screen = await render(
    reader(registry, { placement: "page", conversation: { channelId: groupId } }),
  );
  const heading = screen.getByRole("heading", { name: "Ada, Ben" });
  await expect.element(heading).toBeVisible();
  const label = screen.getByText("Group message", { exact: true }).element();
  expect(headerRow(heading.element()).contains(label)).toBe(true);
  expect(getComputedStyle(label).color).toBe(mutedColor());
  expect(headerRow(heading.element()).querySelectorAll("[data-person-avatar]")).toHaveLength(2);
});

const withVersions = (versions: Record<string, SlackTs>): Result<SlackActivityState> =>
  AsyncResult.success({
    status: { _tag: "connected", userId, teamId },
    rows: [],
    listsVersion: { dms: 0, threads: 0, channels: 0 },
    conversationVersions: versions,
  });

it("shows a new message when the stream reports a change to the open conversation", async () => {
  const { registry, setActivity } = setup();
  state.read = vi.fn(async () => AsyncResult.success(conversation({ messages: [message(5)] })));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();

  await setActivity(withVersions({ [`${channelId}/${ts(1)}`]: ts(9) }));
  await setActivity(withVersions({ [channelId]: ts(4) }));
  expect(state.read).not.toHaveBeenCalled();

  await setActivity(withVersions({ [channelId]: ts(5) }));
  await expect.element(screen.getByText("Message 5")).toBeVisible();
  expect(state.read).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { channelId, limit: 50, after: ts(4) },
  });
});

it("keeps the messages and offers Try again when earlier messages fail to load", async () => {
  const { registry } = setup(
    AsyncResult.success(conversation({ messages: [message(3), message(4)], nextCursor: "c1" })),
  );
  state.read = vi
    .fn()
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))))
    .mockResolvedValueOnce(AsyncResult.success(conversation({ messages: [message(1)] })));
  await using screen = await render(reader(registry));
  await screen.getByRole("button", { name: "Show earlier messages" }).click();
  await expect.element(screen.getByText("Couldn't load earlier messages")).toBeVisible();
  expect(messageTexts(screen.container)).toEqual(["Message 3", "Message 4"]);

  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(screen.getByText("Message 1")).toBeVisible();
  await expect.element(screen.getByText("Couldn't load earlier messages")).not.toBeInTheDocument();
  expect(state.read).toHaveBeenCalledTimes(2);
  expect(state.read).toHaveBeenLastCalledWith({
    environmentId,
    input: { channelId, limit: 50, cursor: "c1" },
  });
});

it("keeps the messages and offers Try again when newer messages fail to load", async () => {
  const { registry, setActivity } = setup();
  state.read = vi
    .fn()
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))))
    .mockResolvedValueOnce(AsyncResult.success(conversation({ messages: [message(5)] })));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();

  await setActivity(activity([row({ ts: ts(5) })]));
  await expect.element(screen.getByText("Couldn't load newer messages")).toBeVisible();
  expect(messageTexts(screen.container)).toHaveLength(4);

  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(screen.getByText("Message 5")).toBeVisible();
  await expect.element(screen.getByText("Couldn't load newer messages")).not.toBeInTheDocument();
  expect(state.read).toHaveBeenLastCalledWith({
    environmentId,
    input: { channelId, limit: 50, after: ts(4) },
  });
});

it("renders delivery under the viewer's own messages only", async () => {
  const mine = by(viewer, 1, { text: "Mine" });
  const theirs = by(ada, 2, { text: "Theirs" });
  await using screen = await render(
    <>
      <SlackMessageRun
        run={{ kind: "run", key: "mine", author: viewer, messages: [mine] }}
        viewerId={userId}
        placement="page"
        renderDelivery={(entry) => <span>{`Sending ${entry.text}`}</span>}
      />
      <SlackMessageRun
        run={{ kind: "run", key: "theirs", author: ada, messages: [theirs] }}
        viewerId={userId}
        placement="page"
        renderDelivery={(entry) => <span>{`Sending ${entry.text}`}</span>}
      />
    </>,
  );
  await expect.element(screen.getByText("Sending Mine")).toBeVisible();
  expect(screen.getByText("Sending Theirs").elements()).toHaveLength(0);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const posted = (seconds: number, text: string, author: SlackPerson = viewer): SlackMessage => ({
  ts: ts(seconds),
  author,
  text,
  files: [],
});
// Any message from after the send counts; this one is always later than the test's clock.
const later = SlackTs.make("4102444800.000100");
type ReaderScreen = Awaited<ReturnType<typeof render>>;
const sendFailure = (error: unknown) => AsyncResult.failure<never, unknown>(Cause.fail(error));
const articleWith = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("article")].filter(
    (article) => article.querySelector(".chat-markdown")?.textContent === text,
  );

async function typeAndSend(screen: ReaderScreen, name: string, text: string) {
  await userEvent.fill(screen.getByRole("textbox", { name }), text);
  await userEvent.keyboard("{Enter}");
}

it("sends once on Enter, shows Sending with a still clock, then Sent, and once the conversation has it, the message alone", async () => {
  const { registry, setConversation } = setup();
  const answer = deferred<unknown>();
  state.send = vi.fn(() => answer.promise);
  await using screen = await render(reader(registry, { placement: "page" }));
  await typeAndSend(screen, "Message #deploys", "  Ship it ");
  expect(state.send).toHaveBeenCalledTimes(1);
  expect(state.send).toHaveBeenCalledWith({
    environmentId,
    input: { channelId, text: "Ship it" },
  });
  await expect.element(screen.getByRole("textbox", { name: "Message #deploys" })).toHaveValue("");

  const sending = screen.getByText("Sending", { exact: true });
  await expect.element(sending).toBeVisible();
  expect(sending.element().closest("[role=status]")).not.toBeNull();
  const [pending] = articleWith(screen.container, "Ship it");
  expect(pending!.querySelector("[class*=lucide-clock]")).not.toBeNull();
  expect(pending!.querySelector(".animate-spin, [data-slot=spinner]")).toBeNull();
  expect(getComputedStyle(pending!.querySelector(".chat-markdown")!).opacity).toBe("0.7");
  expect(pending!.textContent).toContain("You");
  expect(messageTexts(screen.container).at(-1)).toBe("Ship it");

  using _timers = fakeTimers();
  await act(() => answer.resolve(AsyncResult.success({ message: posted(10, "Ship it") })));
  await expect.element(screen.getByText("Sent", { exact: true })).toBeVisible();
  expect(screen.getByText("Sending", { exact: true }).elements()).toHaveLength(0);
  const [sent] = articleWith(screen.container, "Ship it");
  expect(getComputedStyle(sent!.querySelector(".chat-markdown")!).opacity).toBe("1");

  await setConversation(
    AsyncResult.success(
      conversation({
        messages: [message(1), message(2), message(3), message(4), posted(10, "Ship it")],
      }),
    ),
  );
  expect(articleWith(screen.container, "Ship it")).toHaveLength(1);
  await expect.element(screen.getByText("Sent", { exact: true })).toBeVisible();
  await act(() => vi.advanceTimersByTime(3_000));
  expect(screen.getByText("Sent", { exact: true }).elements()).toHaveLength(0);
  expect(articleWith(screen.container, "Ship it")).toHaveLength(1);
  expect(state.send).toHaveBeenCalledTimes(1);
});

it("shows no New divider above a message the viewer just sent in a fully read conversation", async () => {
  const { registry, setConversation } = setup(
    AsyncResult.success(conversation({ slackLastReadTs: ts(4) })),
  );
  state.send = vi.fn(async () => AsyncResult.success({ message: posted(10, "On it") }));
  await using screen = await render(reader(registry, { placement: "page" }));
  await typeAndSend(screen, "Message #deploys", "On it");
  await expect.element(screen.getByText("Sent", { exact: true })).toBeVisible();

  await setConversation(
    AsyncResult.success(
      conversation({
        slackLastReadTs: ts(4),
        messages: [message(1), message(2), message(3), message(4), posted(10, "On it")],
      }),
    ),
  );
  expect(articleWith(screen.container, "On it")).toHaveLength(1);
  expect(newDivider(screen)).toBeNull();
});

it("sends with the button, and adds a line on Shift+Enter without sending", async () => {
  const { registry } = setup();
  await using screen = await render(reader(registry));
  const textbox = screen.getByRole("textbox", { name: "Message #deploys" });
  await userEvent.fill(textbox, "First line");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(state.send).not.toHaveBeenCalled();
  await userEvent.keyboard("second line");
  await expect.element(textbox).toHaveValue("First line\nsecond line");
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(state.send).toHaveBeenCalledTimes(1);
  expect(state.send).toHaveBeenCalledWith({
    environmentId,
    input: { channelId, text: "First line\nsecond line" },
  });
});

it("replies in the open thread", async () => {
  const { registry } = setup(
    AsyncResult.success(conversation({ ref: threadRef, messages: [message(1), message(2)] })),
  );
  await using screen = await render(reader(registry, { conversation: threadRef }));
  await typeAndSend(screen, "Reply in thread", "Agreed");
  expect(state.send).toHaveBeenCalledTimes(1);
  expect(state.send).toHaveBeenCalledWith({
    environmentId,
    input: { channelId, threadTs: ts(1), text: "Agreed" },
  });
  await expect.element(screen.getByRole("button", { name: "Reply" })).toBeDisabled();
});

it("names a direct message's person in the placeholder and the failure", async () => {
  const dmId = SlackChannelId.make("D0000000001");
  const { registry } = setup(
    AsyncResult.success(
      conversation({
        ref: { channelId: dmId },
        conversation: { id: dmId, kind: "dm", name: "Amara Osei", teamId },
        messages: [by(ada, 1)],
      }),
    ),
  );
  state.send = vi.fn(async () =>
    sendFailure(new SlackError({ reason: "failed", message: "refused" })),
  );
  await using screen = await render(reader(registry, { conversation: { channelId: dmId } }));
  await typeAndSend(screen, "Message Amara Osei", "Hi");
  await expect
    .element(screen.getByRole("alert").getByText("Your reply to Amara Osei wasn't sent"))
    .toBeVisible();
  await expect.element(screen.getByText("Slack refused the message.")).toBeInTheDocument();
});

it("disables Send for blank text and sends nothing on Enter", async () => {
  const { registry } = setup();
  await using screen = await render(reader(registry));
  const send = screen.getByRole("button", { name: "Send" });
  await expect.element(send).toBeDisabled();
  await typeAndSend(screen, "Message #deploys", "   \n ");
  await expect.element(send).toBeDisabled();
  expect(state.send).not.toHaveBeenCalled();
  expect(screen.getByText("Sending", { exact: true }).elements()).toHaveLength(0);
});

it("keeps a refused message with Not sent and a banner, and Retry sends it again and clears both", async () => {
  const { registry } = setup();
  const retried = deferred<unknown>();
  state.send = vi
    .fn()
    .mockResolvedValueOnce(
      sendFailure(
        new SlackError({ reason: "rate-limited", message: "busy", retryAfterSeconds: 12 }),
      ),
    )
    .mockReturnValueOnce(retried.promise);
  await using screen = await render(reader(registry));
  await typeAndSend(screen, "Message #deploys", "Ship it");

  const alert = screen.getByRole("alert");
  await expect.element(alert.getByText("Your reply to #deploys wasn't sent")).toBeVisible();
  await expect
    .element(alert.getByText("Slack is busy. Try again in 12 seconds."))
    .toBeInTheDocument();
  await expect.element(screen.getByText("Not sent", { exact: true })).toBeVisible();
  expect(articleWith(screen.container, "Ship it")).toHaveLength(1);
  const [failed] = articleWith(screen.container, "Ship it");
  expect(failed!.querySelector("button")).toBeNull();

  await userEvent.click(alert.getByRole("button", { name: "Retry" }));
  expect(state.send).toHaveBeenCalledTimes(2);
  expect(state.send).toHaveBeenLastCalledWith({
    environmentId,
    input: { channelId, text: "Ship it" },
  });
  await expect.element(screen.getByText("Sending", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText("Not sent", { exact: true }).elements()).toHaveLength(0);

  await act(() => retried.resolve(AsyncResult.success({ message: posted(10, "Ship it") })));
  await expect.element(screen.getByText("Sent", { exact: true })).toBeVisible();
  expect(screen.getByText("Not sent", { exact: true }).elements()).toHaveLength(0);
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(articleWith(screen.container, "Ship it")).toHaveLength(1);
});

it("Discard removes a refused message and its banner without sending again", async () => {
  const { registry } = setup();
  state.send = vi.fn(async () =>
    sendFailure(new SlackError({ reason: "missing-scope", message: "no scope" })),
  );
  await using screen = await render(reader(registry));
  await typeAndSend(screen, "Message #deploys", "Ship it");
  await expect.element(screen.getByText("Not sent", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Slack hasn't given RuCode access to post here."))
    .toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(articleWith(screen.container, "Ship it")).toHaveLength(0);
  expect(messageTexts(screen.container)).toEqual([
    "Message 1",
    "Message 2",
    "Message 3",
    "Message 4",
  ]);
  expect(state.send).toHaveBeenCalledTimes(1);
});

it.each([
  ["Slack's unconfirmed answer", new SlackSendUnconfirmed({ message: "not found" })],
  ["a dropped connection", new Error("socket closed")],
])(
  "asks to check the conversation after %s, and clears it without a second send when the message appears",
  async (_name, error) => {
    const { registry, setConversation } = setup();
    state.send = vi.fn(async () => sendFailure(error));
    await using screen = await render(reader(registry));
    await typeAndSend(screen, "Message #deploys", "Ship it");
    const alert = screen.getByRole("alert");
    await expect.element(alert.getByText("Slack didn't confirm this message")).toBeVisible();
    await expect
      .element(alert.getByText("Check the conversation before you retry."))
      .toBeInTheDocument();
    await expect.element(alert.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect.element(alert.getByRole("button", { name: "Discard" })).toBeVisible();
    await expect.element(screen.getByText("Not sent", { exact: true })).toBeVisible();

    await setConversation(
      AsyncResult.success(
        conversation({
          messages: [...conversation().messages, { ...posted(0, "Ship it"), ts: later }],
        }),
      ),
    );
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Not sent", { exact: true }).elements()).toHaveLength(0);
    expect(articleWith(screen.container, "Ship it")).toHaveLength(1);
    expect(state.send).toHaveBeenCalledTimes(1);
  },
);

it("keeps an unconfirmed message when only someone else's message with the same text appears", async () => {
  const { registry, setConversation } = setup();
  state.send = vi.fn(async () => sendFailure(new SlackSendUnconfirmed({ message: "not found" })));
  await using screen = await render(reader(registry));
  await typeAndSend(screen, "Message #deploys", "Ship it");
  await expect.element(screen.getByText("Slack didn't confirm this message")).toBeVisible();
  await setConversation(
    AsyncResult.success(
      conversation({
        messages: [...conversation().messages, { ...posted(0, "Ship it", ada), ts: later }],
      }),
    ),
  );
  await expect.element(screen.getByText("Slack didn't confirm this message")).toBeVisible();
  expect(articleWith(screen.container, "Ship it")).toHaveLength(2);
});

it("keeps the composer usable while a send is in flight, and settles each message on its own answer", async () => {
  const { registry } = setup();
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  state.send = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await using screen = await render(reader(registry));
  await typeAndSend(screen, "Message #deploys", "One");
  const textbox = screen.getByRole("textbox", { name: "Message #deploys" });
  await expect.element(textbox).toBeEnabled();
  await typeAndSend(screen, "Message #deploys", "Two");
  expect(state.send).toHaveBeenCalledTimes(2);
  expect(state.send).toHaveBeenNthCalledWith(2, {
    environmentId,
    input: { channelId, text: "Two" },
  });
  expect(messageTexts(screen.container).slice(-2)).toEqual(["One", "Two"]);
  expect(screen.getByText("Sending", { exact: true }).elements()).toHaveLength(2);

  await act(() => second.resolve(sendFailure(new SlackError({ reason: "failed", message: "no" }))));
  await expect.element(screen.getByText("Not sent", { exact: true })).toBeVisible();
  expect(screen.getByText("Sending", { exact: true }).elements()).toHaveLength(1);
  const [one] = articleWith(screen.container, "One");
  expect(one!.textContent).toContain("Sending");

  await act(() => first.resolve(AsyncResult.success({ message: posted(10, "One") })));
  await expect.element(screen.getByText("Sent", { exact: true })).toBeVisible();
  expect(screen.getByText("Sending", { exact: true }).elements()).toHaveLength(0);
  expect(screen.getByText("Not sent", { exact: true }).elements()).toHaveLength(1);
});

it("shows the composer in an empty conversation, and the first message sent as its only message", async () => {
  const { registry } = setup(AsyncResult.success(conversation({ messages: [] })));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("No messages yet")).toBeVisible();
  await typeAndSend(screen, "Message #deploys", "Hello there");
  await expect.element(screen.getByText("No messages yet")).not.toBeInTheDocument();
  expect(messageTexts(screen.container)).toEqual(["Hello there"]);
  await expect.element(screen.getByText("Sending", { exact: true })).toBeVisible();
});

it("shows no composer under a read-only grant", async () => {
  const { registry } = setup();
  state.canOperate = false;
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(screen.container.querySelector("textarea, form")).toBeNull();
});

it("shows no composer while Slack is not connected", async () => {
  const { registry } = setup();
  state.activity = activity([], {
    _tag: "not-connected",
    reason: "unauthenticated",
    command: "mcp-gateway",
  });
  await using screen = await render(reader(registry));
  await expect.element(screen.getByText("Message 4")).toBeVisible();
  expect(screen.container.querySelector("textarea, form")).toBeNull();
});

it("keeps the not-connected state and shows no composer when the read says Slack is signed out", async () => {
  const { registry } = setup(slackFailure("unauthenticated"));
  await using screen = await render(reader(registry));
  await expect.element(screen.getByRole("button", { name: "Connect Slack" })).toBeVisible();
  expect(screen.container.querySelector("textarea, form")).toBeNull();
});

it("keeps a message that wasn't sent when the user opens another conversation and comes back", async () => {
  const { registry } = setup();
  state.send = vi.fn(async () => sendFailure(new SlackError({ reason: "failed", message: "no" })));
  await using screen = await render(reader(registry));
  await typeAndSend(screen, "Message #deploys", "Ship it");
  await expect.element(screen.getByText("Not sent", { exact: true })).toBeVisible();

  await screen.rerender(reader(registry, { conversation: threadRef }));
  await expect.element(screen.getByRole("textbox", { name: "Reply in thread" })).toBeVisible();
  expect(screen.getByText("Not sent", { exact: true }).elements()).toHaveLength(0);
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();

  await screen.rerender(reader(registry));
  await expect.element(screen.getByText("Not sent", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Your reply to #deploys wasn't sent")).toBeVisible();
});
