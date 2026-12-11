import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  SlackChannelId,
  SlackTeamId,
  SlackTs,
  SlackUserId,
  type SlackActivityState,
  type SlackConnectionStatus,
  type SlackConversation,
  type SlackConversationRef,
  type SlackConversationSummary,
  type SlackRow,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../../test/render";

type Result<A> = AsyncResult.AsyncResult<A, unknown>;

const state = vi.hoisted(() => ({
  canDismiss: true,
  activity: null as unknown,
  conversation: null as unknown,
  atoms: null as null | { activity: unknown; conversation: unknown },
  dismiss: null as unknown as ReturnType<typeof vi.fn>,
  undismiss: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock(import("~/state/slack"), async () => {
  const { Atom: A } = await import("effect/reactivity");
  const allowed = A.make(true).pipe(A.keepAlive);
  const denied = A.make(false).pipe(A.keepAlive);
  const always = () => allowed;
  const dismissPermission = () => (state.canDismiss ? allowed : denied);
  const activity = A.make(() => state.activity as Result<SlackActivityState>).pipe(A.keepAlive);
  const conversation = A.make(() => state.conversation as Result<SlackConversation>).pipe(
    A.keepAlive,
  );
  state.atoms = { activity, conversation };
  return {
    slackEnvironment: {
      activity: () => activity,
      conversation: () => conversation,
      markSeen: { label: "mark-seen", permissionAtom: always },
      markUnseen: { label: "mark-unseen", permissionAtom: always },
      refreshStatus: { label: "refresh-status", permissionAtom: always },
      dismiss: { label: "dismiss", permissionAtom: dismissPermission },
      undismiss: { label: "undismiss", permissionAtom: dismissPermission },
    } as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label: string }) =>
    command.label === "dismiss"
      ? state.dismiss
      : command.label === "undismiss"
        ? state.undismiss
        : vi.fn(async () => AsyncResult.success(undefined))) as never,
}));
vi.mock(import("~/state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: (() => vi.fn(async () => AsyncResult.success({ messages: [] }))) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettings: ((select?: (settings: unknown) => unknown) => {
    const settings = { timestampFormat: "24-hour" };
    return select ? select(settings) : settings;
  }) as never,
}));

import { ToastProvider } from "../ui/toast";
import { SlackInbox } from "./SlackInbox";

const environmentId = EnvironmentId.make("environment");
const teamId = SlackTeamId.make("T0000000001");
const userId = SlackUserId.make("U0000000009");
const NOW_SECONDS = 1_800_000_000;
const minutesAgo = (minutes: number) => SlackTs.make(`${NOW_SECONDS - minutes * 60}.000100`);

const channel = (id: string, name: string): SlackConversationSummary => ({
  id: SlackChannelId.make(id),
  kind: "channel",
  name,
  teamId,
});
const dm = (id: string): SlackConversationSummary => ({
  id: SlackChannelId.make(id),
  kind: "dm",
  name: null,
  teamId,
});

function row(
  author: string,
  conversation: SlackConversationSummary,
  minutes: number,
  overrides: Partial<SlackRow> = {},
): SlackRow {
  const ts = minutesAgo(minutes);
  return {
    key: `${conversation.id}@${ts}`,
    ref: {
      channelId: conversation.id,
      ...(conversation.kind === "channel" ? { threadTs: ts } : {}),
    },
    conversation,
    author: { name: author, isBot: false },
    ts,
    preview: `${author} wrote this`,
    unread: true,
    unreadCount: null,
    readable: true,
    permalink: `https://example.slack.com/archives/${conversation.id}`,
    ...overrides,
  };
}

const dana = row("Dana Okafor", channel("C0000000001", "deploys"), 2, {
  reason: "mention",
  replyCount: 3,
});
const marcus = row("Marcus Lindqvist", dm("D0000000002"), 9, { reason: "dm", unreadCount: 2 });
const slackbot = row("Slackbot", dm("D0000000003"), 14, { reason: "dm", readable: false });
const elena = row("Elena Vasquez", channel("C0000000004", "oncall-payments"), 38, {
  reason: "thread",
});
const priya = row("Priya Raman", channel("C0000000005", "ci-flaky"), 60, {
  reason: "mention",
  unread: false,
});
const sam = row(
  "Sam Whitaker",
  { id: SlackChannelId.make("G0000000006"), kind: "group-dm", name: null, teamId },
  180,
  { reason: "dm", unread: false },
);
const inbox = [dana, marcus, slackbot, elena, priya, sam];

const connected: SlackConnectionStatus = { _tag: "connected", userId, teamId };

const activity = (
  rows: ReadonlyArray<SlackRow>,
  status: SlackConnectionStatus = connected,
): Result<SlackActivityState> =>
  AsyncResult.success({ status, rows, listsVersion: { dms: 0, threads: 0, channels: 0 } });

const conversationOf = (source: SlackRow): SlackConversation => ({
  ref: source.ref,
  conversation: source.conversation,
  messages: [{ ts: source.ts, author: source.author, text: source.preview, files: [] }],
  unread: false,
  permalink: source.permalink,
});

function setup(initial: Result<SlackActivityState> = activity(inbox)) {
  state.canDismiss = true;
  state.activity = initial;
  state.conversation = AsyncResult.success(conversationOf(dana));
  state.dismiss = vi.fn(async () => AsyncResult.success(undefined));
  state.undismiss = vi.fn(async () => AsyncResult.success(undefined));
  const registry = AtomRegistry.make();
  const atoms = state.atoms!;
  return {
    registry,
    setActivity: (next: Result<SlackActivityState>) =>
      act(() => {
        state.activity = next;
        registry.refresh(atoms.activity as Atom.Atom<Result<SlackActivityState>>);
      }),
  };
}

function Harness(props: {
  readonly environmentId: EnvironmentId | null;
  readonly initial: SlackConversationRef | null;
  readonly onOpen: (conversation: SlackConversationRef) => void;
}) {
  const [conversation, setConversation] = useState(props.initial);
  return (
    <SlackInbox
      environmentId={props.environmentId}
      conversation={conversation}
      onOpenConversation={(next) => {
        props.onOpen(next);
        setConversation(next);
      }}
      onBack={() => setConversation(null)}
    />
  );
}

function inboxUi(
  registry: AtomRegistry.AtomRegistry,
  options: {
    readonly environmentId?: EnvironmentId | null;
    readonly initial?: SlackConversationRef | null;
    readonly onOpen?: (conversation: SlackConversationRef) => void;
  } = {},
) {
  return (
    <RegistryContext.Provider value={registry}>
      <ToastProvider>
        <Harness
          environmentId={
            options.environmentId === undefined ? environmentId : options.environmentId
          }
          initial={options.initial ?? null}
          onOpen={options.onOpen ?? (() => {})}
        />
      </ToastProvider>
    </RegistryContext.Provider>
  );
}

const rowTexts = (scope: Element) =>
  [...scope.querySelectorAll("[role=listitem]")].map((item) => item.textContent ?? "");

const section = (container: HTMLElement, label: string) =>
  page.elementLocator(container.querySelector(`section[aria-label="${label}"]`)!);

const listItem = (container: HTMLElement, author: string) => {
  const item = [...container.querySelectorAll<HTMLElement>("[role=listitem]")].find((element) =>
    element.textContent?.includes(author),
  );
  if (item === undefined) throw new Error(`No row for ${author}`);
  return item;
};

it("groups unread rows under New and read rows under Earlier, newest first", async () => {
  const { registry } = setup();
  await using screen = await render(inboxUi(registry));
  const fresh = screen.getByRole("region", { name: "New" });
  const earlier = screen.getByRole("region", { name: "Earlier" });
  await expect.element(fresh).toBeVisible();

  const freshRows = rowTexts(fresh.element());
  expect(freshRows).toHaveLength(3);
  expect(freshRows[0]).toContain("Dana Okafor");
  expect(freshRows[1]).toContain("Marcus Lindqvist");
  expect(freshRows[2]).toContain("Slackbot");
  const earlierRows = rowTexts(earlier.element());
  expect(earlierRows).toHaveLength(2);
  expect(earlierRows[0]).toContain("Priya Raman");
  expect(earlierRows[1]).toContain("Sam Whitaker");

  expect(freshRows.every((text) => text.includes("Unread"))).toBe(true);
  expect(earlierRows.some((text) => text.includes("Unread"))).toBe(false);
});

it("shows the conversation, time and a sender-prefixed preview on each row, with no label for the kind", async () => {
  const { registry } = setup();
  using _now = vi.spyOn(Date, "now").mockReturnValue(NOW_SECONDS * 1000);
  await using screen = await render(inboxUi(registry));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();

  const danaRow = listItem(screen.container, "Dana Okafor").textContent;
  expect(danaRow).toContain("#deploys");
  expect(danaRow).toContain("2m ago");
  expect(danaRow).not.toContain("Mentioned you");
  expect(danaRow).not.toContain("replies");

  const marcusRow = listItem(screen.container, "Marcus Lindqvist").textContent;
  expect(marcusRow).toContain("Marcus Lindqvist wrote this");
  expect(marcusRow).toContain("2 new messages");

  const samRow = listItem(screen.container, "Sam Whitaker").textContent;
  expect(samRow).toContain("Group message");
  expect(samRow).toContain("Sam: Sam Whitaker wrote this");
  expect(samRow).not.toContain("Direct message");
  expect(marcusRow).not.toContain("Direct message");
});

it("previews the viewer's own latest message with You: and shows the unread dot with a count above one", async () => {
  const mine = row("Biruk", dm("D0000000007"), 5, {
    author: { id: userId, name: "Biruk", isBot: false },
    preview: "On it",
    unread: false,
  });
  const { registry } = setup(activity([marcus, mine]));
  await using screen = await render(inboxUi(registry));
  await expect.element(screen.getByText("You: On it")).toBeVisible();

  const marcusItem = listItem(screen.container, "Marcus Lindqvist");
  const count = [...marcusItem.querySelectorAll("span[aria-hidden=true]")].find(
    (element) => element.textContent === "2",
  );
  expect(count).toBeDefined();
  const mineItem = listItem(screen.container, "On it");
  expect(mineItem.textContent).not.toContain("Unread");
  expect(marcusItem.querySelector(".rounded-full.bg-info")).not.toBeNull();
  expect(mineItem.querySelector(".rounded-full.bg-info")).toBeNull();
});

it("hides Replied in your thread rows under Needs you and shows them under All", async () => {
  const { registry } = setup();
  await using screen = await render(inboxUi(registry));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Elena Vasquez");
  expect(screen.container.textContent).toContain("Sam Whitaker");

  await userEvent.click(screen.getByRole("button", { name: "All" }));
  await expect.element(screen.getByText("Elena: Elena Vasquez wrote this")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Needs you" }));
  await expect.element(screen.getByText("Elena: Elena Vasquez wrote this")).not.toBeInTheDocument();
});

it("shows an unreadable row as Can't show this here, not a button, offering only Open in Slack", async () => {
  const { registry } = setup();
  const onOpen = vi.fn();
  await using screen = await render(inboxUi(registry, { onOpen }));
  await expect.element(screen.getByText("Can't show this here")).toBeVisible();
  const item = listItem(screen.container, "Slackbot");
  expect(item.textContent).not.toContain("Slackbot wrote this");
  expect(item.querySelectorAll("button")).toHaveLength(0);
  const links = [...item.querySelectorAll("a")];
  expect(links.map((link) => link.getAttribute("aria-label"))).toEqual(["Open in Slack"]);
  expect(links[0]!.getAttribute("href")).toBe(slackbot.permalink);

  await userEvent.click(screen.getByText("Can't show this here"));
  expect(onOpen).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("button", { name: "Back" })).not.toBeInTheDocument();
});

it.each(["javascript:alert(1)", "data:text/html,<b>x</b>"])(
  "offers no Open in Slack link for the unsafe permalink %s",
  async (unsafe) => {
    const { registry } = setup(activity([{ ...dana, permalink: unsafe }, marcus]));
    await using screen = await render(inboxUi(registry));
    await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
    await userEvent.hover(listItem(screen.container, "Dana Okafor"));
    expect(listItem(screen.container, "Dana Okafor").querySelector("a")).toBeNull();
    expect(listItem(screen.container, "Marcus Lindqvist").querySelector("a")).not.toBeNull();
  },
);

it("dismisses with the row key, and the toast's Undo undismisses the same key", async () => {
  const { registry } = setup();
  await using screen = await render(inboxUi(registry));
  const item = listItem(screen.container, "Marcus Lindqvist");
  await userEvent.hover(item);
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }).nth(1));
  expect(state.dismiss).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { key: marcus.key },
  });
  await expect.element(page.getByText("Dismissed")).toBeVisible();
  expect(state.undismiss).not.toHaveBeenCalled();

  await page.getByRole("button", { name: "Undo" }).click();
  expect(state.undismiss).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { key: marcus.key },
  });
});

it("shows no Dismissed toast when the dismiss fails", async () => {
  const { registry } = setup();
  state.dismiss = vi.fn(async () => AsyncResult.failure(Cause.fail(new Error("offline"))));
  await using screen = await render(inboxUi(registry));
  await userEvent.hover(listItem(screen.container, "Dana Okafor"));
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }).first());
  await vi.waitFor(() => expect(state.dismiss).toHaveBeenCalledTimes(1));
  await act(() => Promise.resolve());
  await expect.element(page.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
});

it("keeps a dismissed row until the server removes it, and shows it again when it returns", async () => {
  const { registry, setActivity } = setup();
  await using screen = await render(inboxUi(registry));
  await userEvent.hover(listItem(screen.container, "Dana Okafor"));
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }).first());
  await expect.element(page.getByText("Dismissed")).toBeVisible();
  expect(screen.container.textContent).toContain("Dana Okafor");

  await setActivity(activity(inbox.filter((item) => item.key !== dana.key)));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).not.toBeInTheDocument();
  await setActivity(activity(inbox));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
});

it("hides Dismiss under a read-only grant", async () => {
  const { registry } = setup();
  state.canDismiss = false;
  await using screen = await render(inboxUi(registry));
  const item = listItem(screen.container, "Dana Okafor");
  await userEvent.hover(item);
  expect(item.querySelector("[aria-label='Open in Slack']")).not.toBeNull();
  expect(screen.container.querySelector("[aria-label='Dismiss']")).toBeNull();
});

it("opens the reader for the row's conversation, and back restores the list, scroll and focus", async () => {
  const many = Array.from({ length: 30 }, (_, index) =>
    row(
      `Person ${index}`,
      channel(`C1${String(index).padStart(9, "0")}`, `room-${index}`),
      100 + index,
      {
        reason: "mention",
        unread: false,
      },
    ),
  );
  const { registry } = setup(activity(many));
  const target = many[20]!;
  state.conversation = AsyncResult.success(conversationOf(target));
  const onOpen = vi.fn();
  const container = document.createElement("div");
  container.style.height = "400px";
  container.style.display = "flex";
  await using screen = await render(inboxUi(registry, { onOpen }), { container });

  const scroller = screen.container.querySelector<HTMLElement>(".overflow-y-auto")!;
  const targetButton = listItem(screen.container, "Person 20").querySelector("button")!;
  targetButton.scrollIntoView({ block: "center" });
  const scrolledTo = scroller.scrollTop;
  expect(scrolledTo).toBeGreaterThan(0);

  await userEvent.click(targetButton);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(target.ref);
  await expect.element(screen.getByRole("heading", { name: "#room-20" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Back" })).toBeVisible();
  await expect.element(section(screen.container, "Earlier")).not.toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Back" }));
  await expect.element(section(screen.container, "Earlier")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Back" })).not.toBeInTheDocument();
  expect(scroller.scrollTop).toBe(scrolledTo);
  expect(document.activeElement).toBe(
    listItem(screen.container, "Person 20").querySelector("button"),
  );
});

it("opens straight into the reader for a conversation set from outside the list", async () => {
  const { registry } = setup();
  await using screen = await render(inboxUi(registry, { initial: dana.ref }));
  await expect.element(screen.getByRole("button", { name: "Back" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "#deploys" })).toBeVisible();
  await expect.element(section(screen.container, "New")).not.toBeVisible();
});

it("shows skeleton rows until the snapshot arrives, then the list", async () => {
  const { registry, setActivity } = setup(AsyncResult.initial(true));
  await using screen = await render(inboxUi(registry));
  expect(screen.container.querySelectorAll("[data-slot=skeleton]").length).toBeGreaterThan(0);
  expect(screen.container.querySelectorAll("[role=listitem]")).toHaveLength(0);

  await setActivity(activity(inbox));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
  expect(screen.container.querySelectorAll("[data-slot=skeleton]")).toHaveLength(0);
});

it("shows skeleton rows while reconnecting without a user, then the not-connected view", async () => {
  const { registry, setActivity } = setup(activity([], { _tag: "reconnecting" }));
  await using screen = await render(inboxUi(registry));
  expect(screen.container.querySelectorAll("[data-slot=skeleton]").length).toBeGreaterThan(0);

  await setActivity(
    activity([], { _tag: "not-connected", reason: "unauthenticated", command: "mcp-gateway" }),
  );
  await expect.element(screen.getByText("mcp-gateway auth login", { exact: false })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Connect Slack" })).toBeVisible();
  expect(screen.container.querySelectorAll("[data-slot=skeleton]")).toHaveLength(0);
  expect(screen.container.querySelector("[data-slot=toggle-group]")).toBeNull();
});

it("shows the reconnecting banner above the list when the user is known", async () => {
  const { registry } = setup(activity(inbox, { _tag: "reconnecting", userId, teamId }));
  await using screen = await render(inboxUi(registry));
  await expect.element(screen.getByText("Live updates paused. Reconnecting…")).toBeVisible();
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
});

it("shows Nothing needs you when no row passes Needs you, and Nothing here under All", async () => {
  const { registry, setActivity } = setup(activity([elena]));
  await using screen = await render(inboxUi(registry));
  await expect.element(screen.getByText("Nothing needs you")).toBeVisible();
  await expect.element(screen.getByText("Mentions and direct messages show up here")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "All" }));
  await expect.element(screen.getByText("Elena: Elena Vasquez wrote this")).toBeVisible();
  await setActivity(activity([]));
  await expect.element(screen.getByText("Nothing here")).toBeVisible();
  await expect
    .element(screen.getByText("Mentions, direct messages and replies in your threads show up here"))
    .toBeVisible();
});

it("shows Slack isn't available when the subscription fails, and Try again settles on the list", async () => {
  const { registry } = setup(AsyncResult.failure(Cause.fail(new Error("no read grant"))));
  await using screen = await render(inboxUi(registry));
  await expect.element(screen.getByText("Slack isn't available here right now.")).toBeVisible();
  expect(screen.container.querySelector("[data-slot=toggle-group]")).toBeNull();

  state.activity = activity(inbox);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.element(screen.getByText("Dana: Dana Okafor wrote this")).toBeVisible();
});

it("shows Slack isn't available when the thread has no environment", async () => {
  const { registry } = setup();
  await using screen = await render(inboxUi(registry, { environmentId: null }));
  await expect.element(screen.getByText("Slack isn't available here right now.")).toBeVisible();
  expect(screen.container.querySelectorAll("[role=listitem]")).toHaveLength(0);
});

it("opens the workspace in Slack from the menu only when the status names a team", async () => {
  const { registry, setActivity } = setup();
  using _desktop = stubGlobal("desktopBridge", undefined);
  await using screen = await render(inboxUi(registry));
  using open = vi.spyOn(window, "open").mockReturnValue(null);
  await userEvent.click(screen.getByRole("button", { name: "Slack options" }));
  await page.getByRole("menuitem", { name: "Open Slack" }).click();
  expect(open).toHaveBeenCalledExactlyOnceWith(
    `https://app.slack.com/client/${teamId}`,
    "_blank",
    "noopener,noreferrer",
  );

  await setActivity(activity(inbox, { _tag: "connected", userId }));
  await userEvent.click(screen.getByRole("button", { name: "Slack options" }));
  await expect.element(page.getByRole("menuitem", { name: "Slack settings" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Open Slack" })).not.toBeInTheDocument();
});
