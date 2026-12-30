import { pingScope } from "@t3tools/client-runtime/state/ping-sidebar";
import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PingHuddle } from "@t3tools/contracts/pingHuddle";
import type { PingSummary } from "@t3tools/contracts/pingContent";
import type { PingFeature } from "@t3tools/contracts/pingFeatures";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import {
  type TeamRelayChatHistory,
  type TeamRelayChatOverview,
  type TeamRelayThreadSharing,
} from "@t3tools/contracts/teamRelayChat";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { describe, expect, it, vi, onTestFinished } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { applyThemeColorPreview, applyThemePalette, getStandardThemeColors } from "~/themePalette";
import { render } from "../../../test/render";
import { SidebarMessagingHeader, SidebarMessagingNav } from "../sidebar/SidebarMessagingNav";
import { SidebarPinnedManage } from "../sidebar/SidebarPinnedManage";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "../ui/sidebar";
import { TeamRelayChat } from "./TeamRelayChatPage";
import { TeamRelayShareDialogHost } from "./TeamRelayShareDialog";
import { huddleCall } from "./ping/pingHuddleClient";
import { isMessagingConversationOnScreen } from "./messagingOnScreen";
import { resetTeamRelayImagePreviews } from "./teamRelayImagePreview.logic";
import { useSidebarModeStore } from "../../sidebarModeStore";

const environmentId = EnvironmentId.make("laptop");
const pingSummary = Atom.family((_key: string) =>
  Atom.make<PingSummary | null>(null).pipe(Atom.keepAlive),
);
const ME = "a".repeat(64);
const BOB = "b".repeat(64);

const state = vi.hoisted(() => ({
  overview: null as TeamRelayChatOverview | null,
  history: null as TeamRelayChatHistory | null,
  live: null as unknown,
  sharing: null as TeamRelayThreadSharing | null,
  status: null as unknown,
  cards: null as unknown,
  pingFiles: null as unknown,
  pingPins: null as unknown,
  pingLinks: null as unknown,
  pingBookmarks: null as unknown,
  huddle: null as PingHuddle | null,
  configs: new Map<string, unknown>(),
  linkPreview: null as unknown,
  historyError: null as string | null,
  run: vi.fn(
    async (_value: unknown): Promise<{ _tag: string; value?: unknown; cause?: unknown }> => ({
      _tag: "Success",
      value: {},
    }),
  ),
}));

vi.mock("~/state/teamRelay", () => ({
  teamRelayEnvironment: {
    chatOverview: () => "overview",
    status: () => "status",
    chatHistory: () => "history",
    chatLive: () => "live",
    threadSharing: () => "sharing",
    personCards: () => "cards",
    personProfile: () => "profile",
    myProfile: () => "mine",
    bots: () => "bots",
    pingFilesList: () => "pingFiles",
    pingFilesPage: {},
    pingPinsList: () => "pingPins",
    pingLinksList: () => "pingLinks",
    pingLinksPage: {},
    pingBookmarksList: () => "pingBookmarks",
    pingBookmarkAction: {},
    pingPinsSet: {},
    pingFileShare: {},
    updateMyProfile: {},
    updatePingState: {},
    chatAction: {},
    chatHistoryPage: {},
    threadShareAction: { permissionAtom: () => Atom.make(true) },
    huddleAction: { permissionAtom: () => Atom.make(true) },
    huddleIn: () => Atom.make(state.huddle),
    hidePingLinkPreviews: { permissionAtom: () => Atom.make(true) },
    pingLinkPreview: () => "linkPreview",
    summarizePing: { permissionAtom: () => Atom.make(true) },
    pingSummary: (key: string) => pingSummary(key),
  },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: string | null) => ({
    data: atom !== null && atom in state ? state[atom as keyof typeof state] : null,
    isPending: false,
    error: atom === "history" ? state.historyError : null,
    failure: null,
    refresh: () => {},
  }),
}));
vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useServerConfigs: () => state.configs,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./teamRelayAvailability", () => ({
  useTeamRelayChatEnvironmentId: () => "laptop",
}));
vi.mock("./teamRelayShareDialogState", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    teamRelayShareDialogThreadAtom: Atom.make({ environmentId: "laptop", threadId: "thread-1" }),
  };
});

const overview = (patch: Partial<TeamRelayChatOverview> = {}): TeamRelayChatOverview => ({
  me: ME,
  confidentialMode: false,
  channels: [
    {
      groupId: "general",
      name: "general",
      kind: "public",
      member: true,
      members: [ME, BOB],
      lastActivityAt: 1,
    },
    {
      groupId: "dm-1",
      name: "dm",
      kind: "dm",
      member: true,
      members: [ME, BOB],
      lastActivityAt: 1,
    },
  ],
  confidentialPeers: [],
  people: [
    { pubkey: ME, displayName: "Me" },
    { pubkey: BOB, displayName: "Bob" },
  ],
  ...patch,
});

const connected = (orgRole: "member" | "admin" = "member") => ({
  state: "connected",
  identity: { orgRole },
  permissions: null,
});

const setup = (extra: Partial<typeof state> = {}) => {
  Object.assign(state, {
    status: connected(),
    cards: null,
    overview: overview(),
    history: {
      messages: [
        {
          id: "m1",
          author: BOB,
          createdAt: 1_765_000_000,
          content: "hello",
          edited: false,
          attachments: [],
        },
      ],
      activity: [],
      hasMore: false,
    },
    live: null,
    sharing: null,
    pingFiles: { files: [], hasMore: false },
    pingPins: { groupId: "general", pins: [], messages: [] },
    pingLinks: { links: [], hasMore: false },
    pingBookmarks: { groupId: "general", bookmarks: [], folders: [] },
    configs: new Map(),
    linkPreview: null,
    historyError: null,
    huddle: null,
    ...extra,
  });
  state.run.mockReset();
  state.run.mockImplementation(async () => ({ _tag: "Success", value: {} }));
  resetTeamRelayImagePreviews();
};

function MessagingSidebar() {
  const [query, setQuery] = useState("");
  return (
    <aside aria-label="Main sidebar" className="w-64 shrink-0">
      <SidebarMessagingHeader
        searchQuery={query}
        onSearchQueryChange={setQuery}
        onNavigate={() => {}}
      />
      <SidebarMessagingNav searchQuery={query} onNavigate={() => {}} />
      <SidebarPinnedManage mode="messaging" onNavigate={() => {}} />
    </aside>
  );
}

const renderAt = async (conversation: string, width = 1280) => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, 800);
  // As the app lays it out: the main sidebar in Messaging mode, the shell's toggle, then the page.
  const registry = AtomRegistry.make();
  const screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <MessagingSidebar />
        <SidebarTrigger aria-label="Toggle main sidebar" />
        <SidebarInset className="h-dvh min-h-0 overflow-hidden">
          <TeamRelayChat environmentId={environmentId} />
        </SidebarInset>
      </SidebarProvider>
    </RegistryContext>,
    { router: conversation ? `/ping/chat?c=${conversation}` : "/ping/chat" },
  );
  return {
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      registry.dispose();
      await page.viewport(viewport.width, viewport.height);
    },
  };
};
const pingFeaturesOn = (...features: ReadonlyArray<PingFeature>) =>
  new Map([
    [
      environmentId as string,
      { settings: { pingFeatures: Object.fromEntries(features.map((name) => [name, true])) } },
    ],
  ]);
const post = (content: string, extra: Record<string, unknown> = {}) => ({
  environmentId,
  input: {
    _tag: "post",
    groupId: "general",
    content,
    clientOperationId: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/),
    ...extra,
  },
});

describe("TeamRelayChatPage", () => {
  it("shows presence, who is typing, and Seen under my last message in a DM", async () => {
    const now = 1_765_000_100_000;
    vi.setSystemTime(now);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const message = (id: string, author: string, createdAt: number, content: string) => ({
      id,
      author,
      createdAt,
      content,
      edited: false,
      attachments: [],
    });
    setup({
      history: {
        messages: [
          message("m1", BOB, 1_765_000_000, "hello"),
          message("m2", ME, 1_765_000_010, "see you soon"),
        ],
        activity: [],
        hasMore: false,
        receipts: [
          { pubkey: BOB, eventId: "c".repeat(64), at: 1_765_000_010, readAt: 1_765_000_020 },
        ],
      },
      live: {
        messages: [],
        deleted: new Set(),
        activity: [],
        pings: {},
        presence: { [BOB]: { status: "away", until: now + 60_000 } },
        typing: { [BOB]: now + 60_000 },
        receipts: {},
      },
    });
    await using _ = await renderAt("g:dm-1");
    await expect.element(page.getByText("Bob is typing…")).toBeVisible();
    const seenAt = new Date(1_765_000_020_000).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    await expect.element(page.getByText(`Seen ${seenAt}`)).toBeVisible();
    // The typing line floats over the list's bottom edge; the last message must clear it.
    await expect
      .poll(() => {
        const seen = page.getByText(`Seen ${seenAt}`).element().getBoundingClientRect();
        const typing = document.querySelector("[data-messaging-typing]")!.getBoundingClientRect();
        return seen.bottom <= typing.top;
      })
      .toBe(true);
    expect(document.querySelectorAll('[data-presence-dot="away"]').length).toBeGreaterThan(0);

    await userEvent.fill(page.getByRole("textbox", { name: "Message Bob" }), "on my way");
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "typing", groupId: "dm-1" },
    });
    // Typing reports at most every three seconds, however many keys.
    await userEvent.keyboard(" now");
    expect(
      state.run.mock.calls.filter(
        ([call]) => (call as { input: { _tag: string } }).input._tag === "typing",
      ),
    ).toHaveLength(1);

    await userEvent.click(page.getByRole("button", { name: "Profile of Bob" }).nth(1));
    await expect.element(page.getByText("Away", { exact: true })).toBeVisible();
    state.run.mockImplementation(async () => ({ _tag: "Success", value: { groupId: "dm-1" } }));
    await userEvent.click(page.getByRole("button", { name: "Message", exact: true }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "startDm", people: [BOB] },
    });
  });

  it("counts who has seen my last message in a channel", async () => {
    setup({
      history: {
        messages: [
          {
            id: "m1",
            author: ME,
            createdAt: 1_765_000_000,
            content: "standup in 5",
            edited: false,
            attachments: [],
          },
        ],
        activity: [],
        hasMore: false,
        receipts: [
          { pubkey: BOB, eventId: "c".repeat(64), at: 1_765_000_000, readAt: 1_765_000_005 },
        ],
      },
    });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByText("Seen by 1 person")).toBeVisible();
    expect(page.getByText("is typing").elements()).toHaveLength(0);
  });

  it("lists conversations and sends a message only when submitted", async () => {
    setup();
    await using _ = await renderAt("g:general");
    await expect.element(page.getByRole("link", { name: "general" })).toBeVisible();
    await expect.element(page.getByText("hello")).toBeVisible();
    await userEvent.fill(page.getByRole("textbox", { name: "Message #general" }), "hi Bob");
    expect(state.run).not.toHaveBeenCalledWith(post("hi Bob"));
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledWith(post("hi Bob"));
  });

  it("shows no retention notice on a standard DM and hides confidential DMs without confidential mode", async () => {
    setup();
    await using _ = await renderAt("g:dm-1");
    expect(page.getByText(/Your org can read standard DMs/).elements()).toHaveLength(0);
    expect(page.getByText("Confidential", { exact: true }).elements()).toHaveLength(0);
  });

  it("marks a confidential DM end-to-end encrypted and sends it as one", async () => {
    setup({
      overview: overview({ confidentialMode: true }),
      history: { messages: [], activity: [], hasMore: false },
    });
    await using _ = await renderAt(`c:${BOB}`);
    await expect.element(page.getByText("End-to-end encrypted")).toBeVisible();
    await expect.element(page.getByText("Confidential", { exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: /Attach files/ }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Add files or a thread from The Hub" }));
    const plus = page.getByRole("menu");
    expect(plus.getByRole("menuitem", { name: /Attach files/ }).elements()).toHaveLength(0);
    await expect
      .element(plus.getByRole("menuitem", { name: /Invite to The Hub thread/ }))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(plus.getByText("Not available in confidential DMs")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await userEvent.fill(page.getByRole("textbox", { name: "Message Bob" }), "secret");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: {
        _tag: "sendConfidential",
        peer: BOB,
        content: "secret",
        clientOperationId: expect.any(String),
      },
    });
  });

  it("shows the relay's refusal in its own words, and keeps the draft", async () => {
    setup();
    state.run.mockImplementation(async () => ({
      _tag: "Failure",
      cause: Cause.fail(
        new TeamRelayError({
          reason: "refused",
          detail: "guests can message only their channel's members",
        }),
      ),
    }));
    await using _ = await renderAt("g:general");
    await userEvent.fill(page.getByRole("textbox", { name: "Message #general" }), "hi");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("guests can message only their channel's members");
    await expect.element(page.getByRole("textbox", { name: "Message #general" })).toHaveValue("hi");
  });

  it("badges a bot, and lets only the asker answer its Yes/No in the bot's thread", async () => {
    const HELPER = "c".repeat(64);
    const question = (askers: ReadonlyArray<string>) => ({
      id: "m2",
      author: HELPER,
      createdAt: 1_765_000_000,
      content: "Me, may I go ahead?",
      edited: false,
      attachments: [],
      approval: { groupId: "t3-bot", requestId: "request-1", askers },
    });
    const people = [
      { pubkey: ME, displayName: "Me" },
      { pubkey: BOB, displayName: "Bob" },
      { pubkey: HELPER, displayName: "Helper", bot: true as const },
    ];
    setup({
      overview: overview({ people }),
      history: { messages: [question([BOB])], activity: [], hasMore: false },
    });
    {
      await using _ = await renderAt("g:general");
      await expect.element(page.getByText("Bot", { exact: true })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Yes" })).toBeDisabled();
    }
    setup({
      overview: overview({ people }),
      history: { messages: [question([ME])], activity: [], hasMore: false },
    });
    await using _ = await renderAt("g:general");
    await userEvent.click(page.getByRole("button", { name: "Yes" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: {
        _tag: "threadAction",
        groupId: "t3-bot",
        action: "answer_approval",
        requestId: "request-1",
        decision: "accept",
      },
    });
  });
});

describe("Messaging read receipts and forwarding", () => {
  const CAROL = "c".repeat(64);
  const message = (
    id: string,
    author: string,
    createdAt: number,
    content: string,
    extra: Record<string, unknown> = {},
  ) => ({ id, author, createdAt, content, edited: false, attachments: [], ...extra });
  const receipt = (at: number) => ({
    pubkey: BOB,
    eventId: "d".repeat(64),
    at,
    readAt: at + 5,
  });

  it("shows Seen inside my last message, even a grouped follow-up with reactions and replies", async () => {
    setup({
      history: {
        messages: [
          message("m1", BOB, 1_765_000_000, "hello"),
          message("m2", ME, 1_765_000_010, "first"),
          message("m3", ME, 1_765_000_020, "lol", {
            reactions: [{ emoji: "😂", count: 1, authors: [BOB] }],
            replyCount: 2,
          }),
        ],
        activity: [],
        hasMore: false,
        receipts: [receipt(1_765_000_020)],
      },
    });
    {
      await using _ = await renderAt("g:dm-1");
      const seen = page.getByText(/^Seen /);
      await expect.element(seen).toBeVisible();
      const last = document.querySelector('[data-message-id="m3"]')!;
      // In the message's own column, after its reactions and replies, not a row of its own.
      expect(last.querySelectorAll("[data-messaging-receipt]")).toHaveLength(1);
      expect(document.querySelectorAll("[data-messaging-receipt]")).toHaveLength(1);
      const text = page.getByText("lol").element().getBoundingClientRect();
      const line = seen.element().getBoundingClientRect();
      expect(Math.abs(line.left - text.left)).toBeLessThan(24);
      expect(line.top).toBeGreaterThan(text.bottom);
    }

    // A newer message of mine takes the line once it's read.
    setup({
      history: {
        messages: [
          message("m1", BOB, 1_765_000_000, "hello"),
          message("m3", ME, 1_765_000_020, "lol"),
          message("m4", ME, 1_765_000_030, "brb"),
        ],
        activity: [],
        hasMore: false,
        receipts: [receipt(1_765_000_030)],
      },
    });
    await using _ = await renderAt("g:dm-1");
    await expect.element(page.getByText(/^Seen /)).toBeVisible();
    expect(
      document.querySelectorAll('[data-message-id="m4"] [data-messaging-receipt]'),
    ).toHaveLength(1);
    expect(
      document.querySelectorAll('[data-message-id="m3"] [data-messaging-receipt]'),
    ).toHaveLength(0);
  });

  it("forwards from the toolbar to conversations I can post in, or a new DM, with a note", async () => {
    setup({
      overview: overview({
        channels: [
          ...overview().channels,
          {
            groupId: "secret",
            name: "secret",
            kind: "private",
            member: true,
            members: [ME],
            lastActivityAt: 1,
          },
          {
            groupId: "old",
            name: "old",
            kind: "public",
            member: true,
            members: [ME],
            lastActivityAt: 1,
            archived: true,
          },
          {
            groupId: "lurk",
            name: "lurk",
            kind: "public",
            member: false,
            members: [BOB],
            lastActivityAt: 1,
          },
          {
            groupId: "t3-x",
            name: "agent thread",
            kind: "t3_thread",
            member: true,
            members: [ME],
            lastActivityAt: 1,
            level: "full",
          },
        ],
        people: [
          { pubkey: ME, displayName: "Me" },
          { pubkey: BOB, displayName: "Bob" },
          { pubkey: CAROL, displayName: "Carol" },
        ],
      }),
    });
    state.run.mockImplementation(async (value) => {
      const input = (value as { input: { _tag: string } }).input;
      return {
        _tag: "Success",
        value:
          input._tag === "startDm"
            ? { groupId: "dm-carol" }
            : { groupId: "dm-carol", eventId: "e".repeat(64) },
      };
    });
    await using _ = await renderAt("g:general");
    await userEvent.hover(page.getByText("hello"));
    await userEvent.click(page.getByRole("button", { name: "Forward" }));
    const dialog = page.getByRole("dialog", { name: "Forward message" });
    await expect.element(dialog).toBeVisible();
    const options = () =>
      [...document.querySelectorAll("[data-forward-destination]")].map((option) =>
        option.getAttribute("data-forward-destination"),
      );
    // Joined, open conversations, then people without a DM; never archived, unjoined or agent threads.
    expect(options()).toEqual(["g:general", "g:dm-1", "g:secret", `p:${CAROL}`]);
    const send = dialog.getByRole("button", { name: "Send" });
    await expect.element(send).toBeDisabled();
    await userEvent.fill(
      page.getByRole("textbox", { name: "Find a conversation or person" }),
      "car",
    );
    expect(options()).toEqual([`p:${CAROL}`]);
    await userEvent.click(page.getByRole("radio", { name: /Carol/ }));
    await userEvent.fill(page.getByRole("textbox", { name: "Add a message (optional)" }), "fyi");
    await userEvent.click(send);
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "startDm", people: [CAROL] },
    });
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "forward",
        sourceGroupId: "general",
        eventId: "m1",
        groupId: "dm-carol",
        comment: "fyi",
      },
    });
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("shows a forward's note and a card of the original, linking it only for those who can read it", async () => {
    const origin = (groupId: string, id: string) =>
      bytesToHex(sha256(new TextEncoder().encode(`${groupId}\n${id}`)));
    const original = "1".repeat(64);
    const hidden = "2".repeat(64);
    const quote = "↪ Forwarded from Bob in #general\n> numbers are in\n> (1 file not included)";
    setup({
      history: {
        messages: [
          message("f1", ME, 1_765_000_100, `fyi\n\n${quote}`, {
            forwarded: {
              id: original,
              author: BOB,
              createdAt: 1_765_000_000,
              content: "numbers are in",
              source: { _tag: "channel", name: "general" },
              origin: origin("general", original),
              omittedAttachments: 1,
            },
          }),
          message("f2", BOB, 1_765_000_200, "↪ Forwarded from Carol\n> from elsewhere", {
            forwarded: {
              id: hidden,
              author: BOB,
              createdAt: 1_765_000_050,
              content: "from elsewhere",
              source: { _tag: "other" },
              origin: origin("somewhere-private", hidden),
            },
          }),
        ],
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:dm-1");
    await expect.element(page.getByText("numbers are in")).toBeVisible();
    const first = document.querySelector('[data-message-id="f1"]')!;
    expect(first.textContent).toContain("fyi");
    // The plain-text quote is for older clients; this one shows the card instead.
    expect(first.textContent).not.toContain("↪ Forwarded from");
    const card = first.querySelector("[data-relay-forward]")!;
    expect(card.textContent).toContain("Bob");
    expect(card.textContent).toContain("in #general");
    expect(card.textContent).toContain("1 file couldn't be shared here and isn't included.");
    expect(card.textContent).toContain("Forwarded");
    expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toContain(
      "Open original",
    );
    const second = document.querySelector('[data-message-id="f2"] [data-relay-forward]')!;
    expect(second.textContent).toContain("from elsewhere");
    expect(second.textContent).not.toContain("in #");
    expect([...second.querySelectorAll("button")].map((b) => b.textContent)).not.toContain(
      "Open original",
    );

    // Editing a forward edits only my note; the quote stays for older clients.
    await userEvent.click(page.getByRole("textbox", { name: "Message Bob" }));
    await userEvent.keyboard("{ArrowUp}");
    // ArrowUp edits my last message, which is the forward.
    await expect.element(page.getByRole("textbox", { name: "Message Bob" })).toHaveValue("fyi");
    await userEvent.fill(page.getByRole("textbox", { name: "Message Bob" }), "for you");
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: expect.objectContaining({
        _tag: "edit",
        groupId: "dm-1",
        eventId: "f1",
        content: `for you\n\n${quote}`,
      }),
    });
  });
});

describe("Messaging write windows", () => {
  it("offers an operator windows on a bot's question, and shows an open one with End now", async () => {
    const HELPER = "c".repeat(64);
    // On the minute, so the bar's whole minutes left are exact.
    const now = 1_765_000_020_000;
    vi.setSystemTime(now);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const expiresAt = now / 1000 + 90 * 60;
    const messages = [
      {
        id: "m2",
        author: HELPER,
        createdAt: 1_765_000_000,
        content: "Me, may I go ahead?",
        edited: false,
        attachments: [],
        approval: {
          groupId: "t3-bot",
          requestId: "request-1",
          askers: [ME],
          writeWindows: ["once" as const, "15m" as const, "1h" as const],
        },
      },
      {
        id: "m3",
        author: HELPER,
        createdAt: 1_765_000_010,
        content: "Me, I'll make your writes here without asking for an hour.",
        edited: false,
        attachments: [],
        writeWindow: { groupId: "t3-bot", grantId: "ww_1", holders: [ME], expiresAt },
      },
    ];
    setup({
      overview: overview({
        people: [
          { pubkey: ME, displayName: "Me" },
          { pubkey: HELPER, displayName: "Helper", bot: true as const },
        ],
      }),
      history: { messages, activity: [], hasMore: false },
    });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByRole("button", { name: "Allow once" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Allow for 15 min" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Yes" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Allow for 1 hour" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: {
        _tag: "threadAction",
        groupId: "t3-bot",
        action: "answer_approval",
        requestId: "request-1",
        decision: "accept",
        writeWindow: "1h",
      },
    });

    await expect.element(page.getByRole("status").getByText(/1 h 3[01] min left/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "End now" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: {
        _tag: "threadAction",
        groupId: "t3-bot",
        action: "answer_approval",
        endWriteWindow: "ww_1",
      },
    });
  });
});

describe("Messaging collaboration", () => {
  const mine = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
    id,
    author: ME,
    createdAt: 1_765_000_100,
    content,
    edited: false,
    attachments: [],
    ...extra,
  });

  it("searches message text on Enter even when a channel has the same name", async () => {
    setup();
    await using _ = await renderAt("g:general");
    const field = page.getByRole("searchbox", { name: "Search Ping" });
    await userEvent.fill(field, "general");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("textbox", { name: "Search messages" }))
      .toHaveValue("general");
  });

  it("cancels leaving from the sidebar without leaving a details dialog or sending a leave action", async () => {
    setup();
    await using _ = await renderAt("g:general");
    const rail = page.getByRole("navigation", { name: "Conversations" });
    const channel = rail.getByRole("link", { name: "general" });
    await userEvent.hover(channel);
    await userEvent.click(rail.getByRole("button", { name: "Options for general" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Leave channel" }));
    const confirm = page.getByRole("alertdialog");
    await userEvent.click(confirm.getByRole("button", { name: "Cancel" }));
    await expect.element(confirm).not.toBeInTheDocument();
    expect(page.getByRole("dialog").elements()).toHaveLength(0);
    expect(state.run).not.toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ _tag: "leave" }) }),
    );
  });

  it("uses directory photos in the sidebar and opens a moved DM from search inside a collapsed section", async () => {
    onTestFinished(() => localStorage.removeItem("ping-sections:" + pingScope(environmentId, ME)));
    setup({
      cards: { source: "trusphere", cards: [{ pubkey: BOB, avatarUrl: "/icon-192x192.png" }] },
    });
    await using _ = await renderAt("g:general");
    const rail = page.getByRole("navigation", { name: "Conversations" });
    const dm = rail.getByRole("link", { name: "Bob" });
    await expect.element(dm).toBeVisible();
    expect(dm.element().querySelector("img")?.getAttribute("src")).toBe("/icon-192x192.png");
    dm.element().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await userEvent.click(page.getByRole("menuitem", { name: "Move conversation" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Create new section" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Section name" }), "Design");
    await userEvent.keyboard("{Enter}");
    const section = rail.getByRole("region", { name: "Design" });
    await expect.element(section.getByRole("link", { name: "Bob" })).toBeVisible();
    expect(dm.elements()).toHaveLength(1);
    await userEvent.click(section.getByRole("button", { name: "Design" }));
    await expect.element(dm).not.toBeInTheDocument();
    await userEvent.fill(page.getByRole("searchbox", { name: "Search Ping" }), "@bob");
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await expect.element(page.getByRole("textbox", { name: "Message Bob" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Clear Ping search" }));
    await expect.element(section.getByRole("link", { name: "Bob" })).toBeVisible();
  });

  it("has one rail: channels and DMs sit in the main sidebar, with no second column", async () => {
    setup();
    await using _ = await renderAt("g:general");
    const rail = page.getByRole("complementary", { name: "Main sidebar" });
    const lists = page.getByRole("navigation", { name: "Conversations" });
    expect(lists.elements()).toHaveLength(1);
    await expect.element(rail.getByRole("navigation", { name: "Conversations" })).toBeVisible();
    await expect.element(rail.getByText("Channels")).toBeVisible();
    const channel = rail.getByRole("link", { name: "general" });
    await expect.element(channel).toHaveAttribute("aria-current", "page");
    await expect.element(rail.getByText("Direct messages")).toBeVisible();
    const dm = rail.getByRole("link", { name: "Bob" });
    const main = page.getByRole("main");
    await userEvent.fill(rail.getByRole("searchbox", { name: "Search Ping" }), "bo");
    expect(channel.elements()).toHaveLength(0);
    await userEvent.click(dm);
    await expect.element(dm).toHaveAttribute("aria-current", "page");
    await expect.element(main.getByRole("heading", { name: "Bob", level: 1 })).toBeVisible();
    await expect.element(main.getByRole("textbox", { name: "Message Bob" })).toBeVisible();
    await userEvent.click(rail.getByRole("button", { name: "Clear Ping search" }));
    await userEvent.click(channel);
    await expect.element(main.getByRole("textbox", { name: "Message #general" })).toBeVisible();
    expect(page.getByRole("dialog").elements()).toHaveLength(0);
    expect(page.getByRole("navigation", { name: "Messaging sections" }).elements()).toHaveLength(0);
  });

  it("opens message actions as a menu instead of the hover toolbar on a narrow screen", async () => {
    setup();
    await using _ = await renderAt("g:general", 375);
    const text = page.getByText("hello");
    await expect.element(text).toBeVisible();
    await userEvent.hover(text);
    expect(page.getByRole("button", { name: "Reply in thread" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Message actions" }).elements()).toHaveLength(0);
    text
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await expect.element(page.getByRole("menuitem", { name: "Reply in thread" })).toBeVisible();
    await userEvent.click(page.getByRole("menuitem", { name: "React with 👍" }));
    expect(state.run).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ _tag: "react", emoji: "👍" }) }),
    );
  });

  it("reaches the conversation list from the one sidebar control below 768px", async () => {
    setup();
    await using _ = await renderAt("g:general", 375);
    await expect.element(page.getByText("hello")).toBeVisible();
    const main = page.getByRole("main");
    expect(main.getByRole("button", { name: "Back to conversations" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Toggle main sidebar" }));
    await expect.element(page.getByRole("link", { name: "general" })).toBeVisible();
  });

  it("lists Manage pages in the rail only for the roles the relay allows", async () => {
    setup({ status: connected("admin") });
    await using _ = await renderAt("");
    const manage = page.getByRole("list", { name: "Manage Ping" });
    await expect.element(manage.getByText("Org & migration")).toBeVisible();
    await expect.element(manage.getByText("People")).toBeVisible();
  });

  it("greets with a way to start when no conversation is open", async () => {
    setup();
    await using _ = await renderAt("");
    await expect.element(page.getByText("Pick a channel or conversation")).toBeVisible();
    await userEvent.click(page.getByRole("main").getByRole("button", { name: "Browse channels" }));
    await expect.element(page.getByRole("switch", { name: "Show archived" })).toBeVisible();
  });

  it("groups nearby messages but breaks at days, unread boundaries and long pauses", async () => {
    const noon = new Date(2026, 3, 18, 12);
    vi.setSystemTime(noon);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const at = noon.getTime() / 1000;
    const previous = new Date(noon);
    previous.setDate(previous.getDate() - 1);
    const data = overview();
    setup({
      overview: { ...data, channels: [{ ...data.channels[0]!, readCursor: { at, eventId: "a" } }] },
      history: {
        messages: [
          mine("y", "previous day", { createdAt: previous.getTime() / 1000 }),
          mine("a", "first", { createdAt: at }),
          mine("b", "unread", { createdAt: at + 1, author: BOB }),
          mine("c", "compact", { createdAt: at + 100, author: BOB }),
          mine("d", "later", { createdAt: at + 401, author: BOB }),
        ],
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByText("Yesterday", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Today", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("separator", { name: "New messages" })).toBeVisible();
    expect(document.querySelector('[data-message-id="c"] [data-dm-avatar]')).toBeNull();
    expect(document.querySelector('[data-message-id="d"] [data-dm-avatar]')).not.toBeNull();
    await userEvent.hover(page.getByText("compact", { exact: true }));
    expect(getComputedStyle(document.querySelector('[data-message-id="c"] time')!).opacity).toBe(
      "1",
    );
    await userEvent.click(page.getByRole("textbox", { name: "Message #general" }));
    await userEvent.keyboard("{Escape}");
    expect(page.getByRole("separator", { name: "New messages" }).elements()).toHaveLength(0);
  });

  it("shares the Code conversation wallpaper and composer surface in light, dark and custom themes", async () => {
    setup({
      history: {
        messages: [mine("root", "topic"), mine("reply", "details", { rootId: "root" })],
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:general");
    await userEvent.click(page.getByRole("button", { name: "1 reply" }));
    const root = document.documentElement;
    const dark = root.classList.contains("dark");
    const image = URL.createObjectURL(
      new Blob(
        [
          '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="teal"/></svg>',
        ],
        { type: "image/svg+xml" },
      ),
    );
    onTestFinished(() => {
      applyThemePalette(dark ? "dark" : "light");
      root.classList.toggle("dark", dark);
      root.style.removeProperty("--theme-background-image");
      URL.revokeObjectURL(image);
    });
    const area = document.querySelector('[data-workspace-area="conversation"]')!;
    const inset = area.closest('[data-slot="sidebar-inset"]')!;
    const verify = () => {
      const panes = area.querySelectorAll(":scope > div > section,:scope > aside");
      expect(panes).toHaveLength(2);
      for (const pane of panes) {
        const background = getComputedStyle(pane).backgroundColor;
        if (pane.tagName === "ASIDE") {
          // The thread sits on a raised layer that stays translucent over the wallpaper.
          const alpha = Number(/\/\s*([\d.]+)\)$/u.exec(background)?.[1] ?? 1);
          expect(alpha).toBeGreaterThan(0);
          expect(alpha).toBeLessThan(1);
        } else {
          expect(background).toBe("rgba(0, 0, 0, 0)");
        }
        expect(
          getComputedStyle(pane.querySelector(".messages-timeline-scroll")!).backgroundColor,
        ).toBe("rgba(0, 0, 0, 0)");
        const composer = pane.querySelector('[data-slot="composer-shell"]')!;
        expect(
          getComputedStyle(composer).getPropertyValue("--chat-composer-glass-surface").trim(),
        ).not.toBe("");
        expect(getComputedStyle(composer).maxWidth).toBe(
          getComputedStyle(pane.querySelector(".chat-content-lane")!).maxWidth,
        );
      }
    };
    applyThemeColorPreview(getStandardThemeColors("light"), "light", undefined);
    const light = getComputedStyle(inset).backgroundColor;
    verify();
    applyThemeColorPreview(getStandardThemeColors("dark"), "dark", undefined);
    await vi.waitFor(() => expect(getComputedStyle(inset).backgroundColor).not.toBe(light));
    verify();
    applyThemeColorPreview(
      getStandardThemeColors("dark"),
      "dark",
      undefined,
      '[data-workspace-area="conversation"] { background: var(--theme-background-image) center / cover no-repeat; }',
    );
    root.style.setProperty("--theme-background-image", `url("${image}")`);
    expect(getComputedStyle(area).backgroundImage).toContain(image);
    verify();
  });

  it("returns a scrolled-up virtual list to the latest message", async () => {
    setup({
      history: {
        messages: Array.from({ length: 100 }, (_, i) =>
          mine(String(i), "line " + i, { createdAt: 1765000000 + i }),
        ),
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByText("line 99", { exact: true })).toBeVisible();
    const list = document.querySelector<HTMLElement>('[aria-label="Messages"]')!;
    await vi.waitFor(() => expect(list.scrollTop).toBeGreaterThan(500));
    list.scrollTop = 100;
    await userEvent.click(page.getByRole("button", { name: "Jump to latest" }));
    await vi.waitFor(() =>
      expect(list.scrollHeight - list.scrollTop - list.clientHeight).toBeLessThan(3),
    );
  });

  it("uses emoji search from the keyboard and toggles a reaction off", async () => {
    setup({
      history: {
        messages: [
          mine("react", "ready", {
            reactions: [{ emoji: "👍", authors: [BOB, ME], count: 2, myEventId: "r" }],
          }),
        ],
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:general");
    const chip = page.getByRole("button", { name: "👍 2" });
    await expect.element(chip).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(chip);
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "delete", groupId: "general", eventId: "r" },
    });
    await userEvent.hover(page.getByText("ready", { exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Emoji", exact: true }));
    await userEvent.fill(page.getByRole("textbox", { name: "Search emoji" }), "rocket");
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "react", groupId: "general", eventId: "react", author: ME, emoji: "🚀" },
    });
  });

  it("renders markdown and tagged mentions, and reacts from the hover toolbar", async () => {
    setup({
      history: {
        messages: [mine("md", "**hello** @Me and `@Me`", { author: BOB, mentions: [ME] })],
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:general");
    const text = page.getByText("hello", { exact: true });
    await expect.element(text).toBeVisible();
    expect(text.element().tagName).toBe("STRONG");
    expect(document.querySelector('[data-message-id="md"] mark')?.textContent).toBe("@Me");
    expect(document.querySelector('[data-message-id="md"] mark')?.hasAttribute("data-self")).toBe(
      true,
    );
    expect(document.querySelector('[data-message-id="md"] code')?.textContent).toBe("@Me");
    await userEvent.hover(text);
    await userEvent.click(page.getByRole("button", { name: "React with 👍" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "react", groupId: "general", eventId: "md", author: BOB, emoji: "👍" },
    });
    await userEvent.hover(text);
    await userEvent.click(page.getByRole("button", { name: "Message actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Pin to channel" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Edit" }).elements()).toHaveLength(0);
  });

  it("edits the last message and formats, completes emoji and sends multiline drafts", async () => {
    setup({ history: { messages: [mine("own", "original")], activity: [], hasMore: false } });
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.click(box);
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(box).toHaveValue("original");
    await userEvent.keyboard("{Escape}");
    await userEvent.fill(box, "hello");
    (box.element() as HTMLTextAreaElement).select();
    await userEvent.keyboard("{Control>}b{/Control}");
    await expect.element(box).toHaveValue("**hello**");
    await userEvent.fill(box, ":rocket");
    await userEvent.keyboard("{Tab}");
    await expect.element(box).toHaveValue("🚀 ");
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}go{Enter}");
    expect(state.run).toHaveBeenCalledWith(post("🚀 \ngo"));
  });

  it("keeps separate drafts across Alt+Arrow conversation switches", async () => {
    setup();
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "unsent");
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    await expect.element(page.getByRole("textbox", { name: "Message Bob" })).toHaveValue("");
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    await expect.element(box).toHaveValue("unsent");
  });

  it("autocompletes a channel bot and shows who will be notified", async () => {
    const data = overview();
    setup({
      overview: {
        ...data,
        people: [data.people[0]!, { pubkey: BOB, displayName: "Build Bot", bot: true }],
      },
    });
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "@Bui");
    await expect.element(page.getByRole("option", { name: "Build Bot" })).toBeVisible();
    await userEvent.keyboard("{Tab}");
    await expect.element(page.getByText("Will notify: @Build Bot")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledWith(post("@Build Bot", { mentions: [BOB] }));
  });

  it("autocompletes an @mention and tags the person on send", async () => {
    setup();
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "hi @Bo");
    await expect.element(page.getByRole("option", { name: "Bob" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(box).toHaveValue("hi @Bob ");
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledWith(post("hi @Bob", { mentions: [BOB] }));
  });

  it("runs a slash command from the keyboard and answers only here", async () => {
    setup({ configs: pingFeaturesOn("slashCommands") });
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "/to");
    await expect.element(page.getByRole("option", { name: /^\/topic/ })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(box).toHaveValue("/topic ");
    await userEvent.keyboard("Launch week{Enter}");
    await expect.element(box).toHaveValue("");
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "editMetadata", groupId: "general", about: "Launch week" },
    });
    const replies = page.getByRole("log", { name: "Only visible to you" });
    await expect.element(replies.getByText("Channel updated.")).toBeVisible();
    await userEvent.click(replies.getByRole("button", { name: "Dismiss" }));
    await expect.element(replies.getByText("Channel updated.")).not.toBeInTheDocument();

    await userEvent.fill(box, "/nope");
    await userEvent.keyboard("{Enter}");
    await expect.element(replies.getByText(/There's no \/nope command/)).toBeVisible();
    await expect.element(box).toHaveValue("/nope");
    expect(state.run).not.toHaveBeenCalledWith(post("/nope"));

    await userEvent.fill(box, "/dm general");
    await userEvent.keyboard("{Enter}");
    await expect.element(replies.getByText("Nobody here is called “general”.")).toBeVisible();
  });

  it("lists a bot's commands after Ping's own, and sends one to its bot", async () => {
    const data = overview();
    const bot = "c".repeat(64);
    const news = { name: "topic-news", args: "[subject]", help: "Finds news" };
    setup({
      configs: pingFeaturesOn("slashCommands"),
      overview: {
        ...data,
        channels: data.channels.map((channel) => ({
          ...channel,
          members: [...channel.members, bot],
          botCommands: [{ bot, commands: [news] }],
        })),
        people: [...data.people, { pubkey: bot, displayName: "News Bot", bot: true }],
      },
    });
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "/topic");
    await expect
      .element(page.getByRole("option").nth(1))
      .toHaveTextContent("/topic-newsNews Bot[subject] · Finds news");
    await userEvent.fill(box, "/topic-");
    await userEvent.keyboard("{Enter}");
    await expect.element(box).toHaveValue("/topic-news ");
    await userEvent.keyboard("today{Enter}");
    await expect.element(box).toHaveValue("");
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: {
        _tag: "botCommand",
        groupId: "general",
        bot,
        mentions: [],
        content: "/topic-news today",
      },
    });
  });

  it("joins the huddle with /huddle as the header's button does, only with huddles on", async () => {
    const join = vi.spyOn(huddleCall, "join").mockResolvedValue();
    onTestFinished(() => join.mockRestore());
    const media = { audio: true, video: false, screenSince: null };
    const huddle = { huddleId: "huddle-1", startedAt: 1, startedBy: BOB };
    setup({
      configs: pingFeaturesOn("slashCommands", "huddles"),
      huddle: {
        groupId: "general",
        huddle,
        participants: [{ pubkey: BOB, sessionId: "session-bob", joinedAt: 1, media }],
      },
    });
    const box = page.getByRole("textbox", { name: "Message #general" });
    const button = page.getByRole("button", { name: /huddle/ });
    {
      await using _ = await renderAt("g:general");
      await userEvent.click(button);
      await userEvent.fill(box, "/huddle");
      await userEvent.keyboard("{Enter}");
      await expect.element(box).toHaveValue("");
      const target = { environmentId, groupId: "general", huddle };
      expect(join.mock.calls).toEqual([[target], [target]]);
    }
    setup({ configs: pingFeaturesOn("slashCommands") });
    await using _ = await renderAt("g:general");
    await userEvent.fill(box, "/h");
    await expect.element(page.getByRole("option", { name: /help/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /huddle/ })).not.toBeInTheDocument();
    await expect.element(button).not.toBeInTheDocument();
  });

  it("answers a command while the history can't load", async () => {
    setup({ configs: pingFeaturesOn("slashCommands"), history: null, historyError: "Offline." });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByText("Offline.")).toBeVisible();
    await userEvent.fill(page.getByRole("textbox", { name: "Message #general" }), "/help");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Commands you can use here:")).toBeVisible();
  });

  it("sends a leading slash as text while slash commands are off", async () => {
    setup();
    await using _ = await renderAt("g:general");
    await userEvent.fill(page.getByRole("textbox", { name: "Message #general" }), "/topic");
    await expect.element(page.getByRole("option")).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledWith(post("/topic"));
  });

  it("offers @channel with its reach and tags it on send", async () => {
    setup({ configs: pingFeaturesOn("mentions") });
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "ship it @chan");
    await expect
      .element(page.getByRole("option", { name: /@channel.*Notifies 1 person/ }))
      .toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Will notify: @channel (1 person)")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledWith(post("ship it @channel", { groupMention: "channel" }));
  });

  it("opens a thread, replies in it and also sends to the channel", async () => {
    setup({
      history: {
        messages: [
          {
            id: "root",
            author: BOB,
            createdAt: 1_765_000_000,
            content: "deploy?",
            edited: true,
            attachments: [],
          },
          { ...mine("r1", "thread only reply"), rootId: "root" },
        ],
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByText("(edited)")).toBeVisible();
    expect(page.getByText("thread only reply").elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "1 reply" }));
    const thread = page.getByRole("complementary", { name: "Thread" });
    await expect.element(thread.getByText("thread only reply")).toBeVisible();
    await userEvent.fill(thread.getByRole("textbox", { name: "Reply in thread" }), "yes");
    await userEvent.click(thread.getByRole("checkbox"));
    await userEvent.click(thread.getByRole("button", { name: "Reply", exact: true }));
    expect(state.run).toHaveBeenCalledWith(post("yes", { rootId: "root", alsoToChannel: true }));
    await userEvent.click(thread.getByRole("textbox", { name: "Reply in thread" }));
    await userEvent.keyboard("{Escape}");
    expect(page.getByRole("complementary", { name: "Thread" }).elements()).toHaveLength(0);
  });

  it.each([
    { width: 1280, threadStays: true },
    { width: 600, threadStays: false },
  ])(
    "shows a thread's first message in the channel at $width px",
    async ({ width, threadStays }) => {
      setup({
        history: {
          messages: [mine("root", "topic"), mine("reply", "details", { rootId: "root" })],
          activity: [],
          hasMore: false,
        },
      });
      await using _ = await renderAt("g:general", width);
      await userEvent.click(page.getByRole("button", { name: "1 reply" }));
      const thread = page.getByRole("complementary", { name: "Thread" });
      await userEvent.click(thread.getByRole("button", { name: "View in channel" }));
      expect(page.getByRole("complementary", { name: "Thread" }).elements()).toHaveLength(
        threadStays ? 1 : 0,
      );
      await expect
        .element(page.getByRole("region", { name: "general" }).getByText("topic"))
        .toBeVisible();
    },
  );

  it("removes a message only after confirming, and marks removed ones", async () => {
    setup({
      history: { messages: [mine("m9", "oops")], activity: [], hasMore: false },
      live: { messages: [], deleted: new Set(["gone"]), activity: [], pings: {} },
    });
    await using _ = await renderAt("g:general");
    await userEvent.hover(page.getByText("oops"));
    await userEvent.click(page.getByRole("button", { name: "Message actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Remove" }));
    expect(state.run).not.toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ _tag: "delete" }) }),
    );
    await userEvent.click(page.getByRole("button", { name: "Remove", exact: true }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "delete", groupId: "general", eventId: "m9" },
    });
  });

  it("locks an archived channel and offers an org admin Restore", async () => {
    setup({
      overview: overview({
        channels: [
          {
            groupId: "general",
            name: "general",
            kind: "public",
            member: true,
            members: [ME, BOB],
            lastActivityAt: 1,
            archived: true,
          },
        ],
      }),
      status: connected("admin"),
    });
    await using _ = await renderAt("g:general");
    await expect
      .element(page.getByText("This channel is archived.", { exact: false }))
      .toBeVisible();
    expect(page.getByRole("textbox", { name: /^Message/ }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Restore channel" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "restoreChannel", groupId: "general" },
    });
  });

  it("searches Messaging from Mod+F and jumps to a hit", async () => {
    setup();
    state.run.mockImplementation(async (value) => {
      const input = (value as { input: { _tag: string } }).input;
      if (input._tag === "fetchAround") {
        return {
          _tag: "Success",
          value: {
            around: {
              messages: [mine("m0", "Only in general")],
              activity: [],
              hasMore: false,
            },
          },
        };
      }
      return input._tag === "search"
        ? {
            _tag: "Success",
            value: {
              found: [
                {
                  groupId: "general",
                  message: {
                    id: "m1",
                    author: BOB,
                    createdAt: 1_765_000_000,
                    content: "hello",
                    edited: false,
                    attachments: [],
                  },
                },
              ],
            },
          }
        : { _tag: "Success", value: {} };
    });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByText("hello")).toBeVisible();
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    const box = page.getByRole("textbox", { name: "Search messages" });
    await expect.element(box).toBeVisible();
    // Typing searches on its own after a debounce. Wait for that hit: an Enter pressed once
    // the results are current opens the hit instead of searching.
    await userEvent.fill(box, "hello");
    await expect.element(page.getByRole("option")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Only in general")).toBeVisible();
    await userEvent.click(page.getByRole("link", { name: "Bob" }));
    await expect.element(page.getByRole("textbox", { name: "Message Bob" })).toBeVisible();
    expect(page.getByText("Only in general").elements()).toHaveLength(0);
    expect(state.run).toHaveBeenCalledWith(
      {
        environmentId,
        input: {
          _tag: "fetchAround",
          around: {
            conversation: { _tag: "group", groupId: "general" },
            eventId: "m1",
            before: 25,
            after: 25,
          },
        },
      },
      { signal: expect.any(AbortSignal) },
    );
  });
});

describe("Messaging image attachments", () => {
  // A 2×1 PNG; a message that calls it a JPEG must not show it.
  const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=";
  const attachment = (name: string, mime: string, sha: string) => ({
    sha256: sha.repeat(64),
    name,
    mime,
    size: 2048,
  });
  const withAttachments = (attachments: ReadonlyArray<ReturnType<typeof attachment>>) =>
    setup({
      history: {
        messages: [
          {
            id: "m1",
            author: BOB,
            createdAt: 1_765_000_000,
            content: "look",
            edited: false,
            attachments,
          },
        ],
        activity: [],
        hasMore: false,
      },
    });
  const serve = (files: Record<string, string | null>) =>
    state.run.mockImplementation(async (value) => {
      const input = (value as { input: { _tag: string; sha256?: string } }).input;
      if (input._tag !== "download") return { _tag: "Success", value: {} };
      const data = files[input.sha256!.slice(0, 1)];
      return data === null || data === undefined
        ? {
            _tag: "Failure",
            cause: Cause.fail(new TeamRelayError({ reason: "refused", detail: "gone" })),
          }
        : { _tag: "Success", value: { file: { mime: "image/png", dataBase64: data } } };
    });

  it("shows an image inline and opens it in the lightbox", async () => {
    withAttachments([attachment("image.png", "image/png", "1")]);
    serve({ "1": PNG });
    await using _ = await renderAt("g:general");
    const open = page.getByRole("button", { name: "Open image image.png" });
    await expect.element(open).toBeVisible();
    await expect.element(open.getByRole("img", { name: "image.png" })).toBeVisible();
    expect(page.getByRole("button", { name: "Download image.png" }).elements()).toHaveLength(0);
    await userEvent.click(open);
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("button", { name: "Download image.png" })).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Close image preview" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    // The preview came from one download; reopening the lightbox fetched nothing more.
    expect(
      state.run.mock.calls.filter(
        ([value]) => (value as { input: { _tag: string } }).input._tag === "download",
      ),
    ).toHaveLength(1);
  });

  it.each([
    ["taller", 300, 900, 360],
    ["shorter", 1600, 500, 113],
  ] as const)(
    "keeps a last-message image fully in view once it loads %s, with no Jump to latest",
    async (_label, width, height, shown) => {
      // The 320×240 placeholder grows or shrinks to the image's own aspect when it decodes.
      const tall = (() => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        return canvas.toDataURL("image/png").split(",")[1]!;
      })();
      setup({
        history: {
          messages: [
            ...Array.from({ length: 40 }, (_, i) => ({
              id: `t${i}`,
              author: BOB,
              createdAt: 1_765_000_000 + i,
              content: `line ${i}`,
              edited: false,
              attachments: [],
            })),
            {
              id: "pic",
              author: BOB,
              createdAt: 1_765_000_100,
              content: "",
              edited: false,
              attachments: [attachment("tall.png", "image/png", "5")],
            },
          ],
          activity: [],
          hasMore: false,
        },
      });
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      state.run.mockImplementation(async (value) => {
        const input = (value as { input: { _tag: string } }).input;
        if (input._tag !== "download") return { _tag: "Success", value: {} };
        await gate;
        return { _tag: "Success", value: { file: { mime: "image/png", dataBase64: tall } } };
      });
      await using _ = await renderAt("g:general");
      await expect.element(page.getByRole("img", { name: "Loading image tall.png" })).toBeVisible();
      const list = document.querySelector<HTMLElement>('[aria-label="Messages"]')!;
      await vi.waitFor(() =>
        expect(list.scrollHeight - list.scrollTop - list.clientHeight).toBeLessThan(3),
      );
      release();
      const open = page.getByRole("button", { name: "Open image tall.png" });
      await expect.element(open).toBeVisible();
      await vi.waitFor(() => expect(open.element().getBoundingClientRect().height).toBe(shown));
      const composer = document.querySelector('[data-slot="composer-shell"]')!;
      await vi.waitFor(() => {
        const image = open.element().getBoundingClientRect();
        expect(image.bottom).toBeLessThanOrEqual(list.getBoundingClientRect().bottom);
        expect(image.bottom).toBeLessThanOrEqual(composer.getBoundingClientRect().top);
        expect(page.getByRole("button", { name: "Jump to latest" }).elements()).toHaveLength(0);
      });
    },
  );

  it("floats Jump to latest over the list, and jumping shows the whole last image", async () => {
    const wide = (() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1600;
      canvas.height = 1000;
      return canvas.toDataURL("image/png").split(",")[1]!;
    })();
    setup({
      history: {
        messages: [
          ...Array.from({ length: 60 }, (_, i) => ({
            id: `t${i}`,
            author: BOB,
            createdAt: 1_765_000_000 + i,
            content: `line ${i}`,
            edited: false,
            attachments: [],
          })),
          {
            id: "pic",
            author: BOB,
            createdAt: 1_765_000_100,
            content: "",
            edited: false,
            attachments: [attachment("shot.png", "image/png", "6")],
          },
        ],
        activity: [],
        hasMore: false,
      },
    });
    serve({ "6": wide });
    await using _ = await renderAt("g:general");
    const open = page.getByRole("button", { name: "Open image shot.png" });
    await expect.element(open).toBeVisible();
    const list = document.querySelector<HTMLElement>('[aria-label="Messages"]')!;
    const jump = page.getByRole("button", { name: "Jump to latest" });
    await vi.waitFor(() => {
      expect(list.scrollHeight - list.scrollTop - list.clientHeight).toBeLessThan(3);
      expect(jump.elements()).toHaveLength(0);
    });
    const height = list.clientHeight;
    list.scrollTop = 0;
    await expect.element(jump).toBeVisible();
    // The pill floats over the list instead of taking a row: the list keeps its height.
    expect(list.clientHeight).toBe(height);
    await userEvent.click(jump);
    await vi.waitFor(() => {
      expect(list.scrollHeight - list.scrollTop - list.clientHeight).toBeLessThan(3);
      expect(jump.elements()).toHaveLength(0);
      const image = open.element().getBoundingClientRect();
      expect(image.height).toBe(225);
      expect(image.bottom).toBeLessThanOrEqual(list.getBoundingClientRect().bottom);
    });
  });

  it("copies and saves an image from the message's right-click menu", async () => {
    withAttachments([attachment("image.png", "image/png", "1")]);
    serve({ "1": PNG });
    await using _ = await renderAt("g:general");
    const open = page.getByRole("button", { name: "Open image image.png" });
    await expect.element(open).toBeVisible();
    const written: string[] = [];
    using _write = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) written.push(...item.types);
      for (const item of items) for (const type of item.types) await item.getType(type);
    });
    const clicked: string[] = [];
    using _download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this.download);
    });
    const rightClick = () =>
      open
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(rightClick()).toBe(false);
    await userEvent.click(page.getByRole("menuitem", { name: "Copy image" }));
    await vi.waitFor(() => expect(written).toContain("image/png"));
    rightClick();
    await userEvent.click(page.getByRole("menuitem", { name: "Save image" }));
    await vi.waitFor(() => expect(clicked).toEqual(["image.png"]));
    // Text right-clicked elsewhere in the row offers no image actions.
    page
      .getByText("look", { exact: true })
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await expect.element(page.getByRole("menuitem", { name: "Copy text" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Copy image" }).elements()).toHaveLength(0);
  });

  it("keeps a card for SVG, for bytes that aren't the declared type, and for a failed fetch", async () => {
    withAttachments([
      attachment("logo.svg", "image/svg+xml", "2"),
      attachment("photo.jpg", "image/jpeg", "3"),
      attachment("gone.png", "image/png", "4"),
    ]);
    serve({ "2": PNG, "3": PNG, "4": null });
    await using _ = await renderAt("g:general");
    for (const name of ["logo.svg", "photo.jpg", "gone.png"])
      await expect.element(page.getByRole("button", { name: `Download ${name}` })).toBeVisible();
    expect(page.getByRole("button", { name: /^Open image/ }).elements()).toHaveLength(0);
    expect(page.getByRole("img", { name: /^Loading image/ }).elements()).toHaveLength(0);
    // SVG is never fetched for a preview.
    expect(state.run).not.toHaveBeenCalledWith(
      expect.objectContaining({ input: { _tag: "download", sha256: "2".repeat(64) } }),
    );
  });
});

describe("Messaging message context menu", () => {
  const message = (id: string, author: string, content: string) => ({
    id,
    author,
    createdAt: 1_765_000_000,
    content,
    edited: false,
    attachments: [],
  });
  const copied = () => {
    const texts: string[] = [];
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        texts.push(text);
      });
    const write = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items)
        if (item.types.includes("text/plain"))
          texts.push(await (await item.getType("text/plain")).text());
    });
    onTestFinished(() => {
      writeText.mockRestore();
      write.mockRestore();
    });
    return texts;
  };
  const rightClick = (element: Element) =>
    element.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 200,
        clientY: 200,
      }),
    );

  it("offers the toolbar's actions plus copy, edit and remove on a wide screen, instead of the native menu", async () => {
    setup({
      history: {
        messages: [message("own", ME, "ship **it** today")],
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:general");
    const texts = copied();
    const text = page.getByText("ship", { exact: false });
    await expect.element(text).toBeVisible();
    // Cancelled, so neither the browser's nor Electron's native menu opens too.
    expect(rightClick(text.element())).toBe(false);
    for (const name of [
      "React with 👍",
      "Reply in thread",
      "Copy link",
      "Forward…",
      "Copy text",
      "Pin to channel",
      "Edit",
      "Remove",
    ])
      await expect.element(page.getByRole("menuitem", { name })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Copy selection" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("menuitem", { name: "Copy text" }));
    await vi.waitFor(() => expect(texts).toEqual(["ship **it** today"]));
    rightClick(text.element());
    await userEvent.click(page.getByRole("menuitem", { name: "Edit" }));
    await expect
      .element(page.getByRole("textbox", { name: "Message #general" }))
      .toHaveValue("ship **it** today");
  });

  it("copies just the selected text when right-clicking a selection", async () => {
    setup({
      history: { messages: [message("m", BOB, "alpha beta gamma")], activity: [], hasMore: false },
    });
    await using _ = await renderAt("g:general");
    const texts = copied();
    const text = page.getByText("alpha beta gamma");
    await expect.element(text).toBeVisible();
    const node = text.element().firstChild!;
    const range = document.createRange();
    range.setStart(node, 6);
    range.setEnd(node, 10);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    rightClick(text.element());
    await userEvent.click(page.getByRole("menuitem", { name: "Copy selection" }));
    await vi.waitFor(() => expect(texts).toEqual(["beta"]));
    // Someone else's message has no Edit or Remove.
    rightClick(text.element());
    await expect.element(page.getByRole("menuitem", { name: "Copy text" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Edit" }).elements()).toHaveLength(0);
    expect(page.getByRole("menuitem", { name: "Remove" }).elements()).toHaveLength(0);
  });

  it.each([
    ["Shift+F10", "{Shift>}{F10}{/Shift}"],
    ["the context-menu key", "{ContextMenu}"],
  ])("opens the menu from the keyboard with %s on a focused row", async (_name, keys) => {
    setup({ history: { messages: [message("m", BOB, "hello")], activity: [], hasMore: false } });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByText("hello")).toBeVisible();
    const row = document.querySelector<HTMLElement>('[data-message-id="m"]')!;
    row.focus();
    expect(document.activeElement).toBe(row);
    await userEvent.keyboard(keys);
    const menu = page.getByRole("menu");
    await expect.element(menu.getByRole("menuitem", { name: "Reply in thread" })).toBeVisible();
    await vi.waitFor(() => expect(menu.element().contains(document.activeElement)).toBe(true));
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  });
});

describe("TeamRelayShareDialog", () => {
  it("changes a share's level, revokes it, and no longer offers full access", async () => {
    setup({
      sharing: {
        groupId: "t3-abc",
        shares: [{ subjectType: "person", subjectId: "p-bob", level: "view" }],
        people: [{ personId: "p-bob", displayName: "Bob", level: "view" }],
        candidates: { people: [], groups: [], channels: [{ id: "c-1", name: "launch" }] },
        caps: null,
      },
    });
    await using _ = await render(<TeamRelayShareDialogHost />, { router: false });
    await expect.element(page.getByRole("combobox", { name: "Level for Bob" })).toBeVisible();
    await userEvent.click(page.getByRole("combobox", { name: "Level for Bob" }));
    await userEvent.click(page.getByRole("option", { name: "Prompt" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "share",
        threadId: ThreadId.make("thread-1"),
        subjectType: "person",
        subjectId: "p-bob",
        level: "prompt",
      },
    });
    await userEvent.click(page.getByRole("button", { name: "Revoke" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "unshare", threadId: "thread-1", subjectType: "person", subjectId: "p-bob" },
    });
    await userEvent.click(page.getByRole("combobox", { name: "Level", exact: true }));
    expect(page.getByRole("option", { name: "Full" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("option", { name: "Prompt" }));
    await expect
      .element(page.getByText("There's no one of this kind you can share with."))
      .toBeVisible();
    await userEvent.click(page.getByRole("combobox", { name: "Share with" }));
    await userEvent.click(page.getByRole("option", { name: "Channel" }));
    await userEvent.click(page.getByRole("combobox", { name: "Who" }));
    await userEvent.click(page.getByRole("option", { name: "#launch" }));
    await userEvent.click(page.getByRole("button", { name: "Share", exact: true }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "share",
        threadId: ThreadId.make("thread-1"),
        subjectType: "channel",
        subjectId: "c-1",
        level: "prompt",
      },
    });
  });

  it("manages each person, lists invites with revoke, and confirms stopping", async () => {
    setup({
      sharing: {
        groupId: "t3-abc",
        shares: [],
        people: [{ personId: "p-bob", displayName: "Bob", level: "comment" }],
        candidates: { people: [], groups: [], channels: [] },
        caps: null,
        invites: [
          {
            inviteId: "invite-0001",
            conversation: "general",
            eventId: "e".repeat(64),
            level: "view",
            scope: "conversation",
            invitees: 3,
            joined: 1,
            sentAt: 1,
            expiresAt: null,
            state: "open",
          },
        ],
      },
    });
    await using _ = await render(<TeamRelayShareDialogHost />, { router: false });
    await userEvent.click(page.getByRole("combobox", { name: "What Bob can do" }));
    expect(page.getByRole("option", { name: "Full" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("option", { name: "View only" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "share",
        threadId: "thread-1",
        subjectType: "person",
        subjectId: "p-bob",
        level: "view",
      },
    });
    await userEvent.click(page.getByRole("button", { name: "Remove Bob" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "removePerson", threadId: "thread-1", personId: "p-bob" },
    });
    const invites = page.getByRole("list", { name: "Invites in Ping" });
    await expect.element(invites.getByText("#general", { exact: false })).toBeVisible();
    await expect.element(invites.getByText("1 of 3 joined", { exact: false })).toBeVisible();
    await userEvent.click(invites.getByRole("button", { name: "Revoke" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "revokeInvite", inviteId: "invite-0001" },
    });
    state.run.mockClear();
    await userEvent.click(page.getByRole("button", { name: "Stop sharing" }));
    const confirm = page.getByRole("alertdialog");
    await expect.element(confirm.getByText("Stop sharing this thread?")).toBeVisible();
    expect(state.run).not.toHaveBeenCalled();
    await userEvent.click(confirm.getByRole("button", { name: "Stop sharing" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "stopSharing", threadId: "thread-1" },
    });
  });
});

describe("Messaging composer", () => {
  it("toggles the formatting bar, which formats the selection as Markdown", async () => {
    setup();
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "hello");
    (box.element() as HTMLTextAreaElement).select();
    expect(page.getByRole("toolbar", { name: "Formatting" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Formatting" }));
    const bar = page.getByRole("toolbar", { name: "Formatting" });
    await userEvent.click(bar.getByRole("button", { name: "Bold" }));
    await expect.element(box).toHaveValue("**hello**");
    await userEvent.click(bar.getByRole("button", { name: "Bulleted list" }));
    await expect.element(box).toHaveValue("- **hello**");
    await userEvent.click(bar.getByRole("button", { name: "Bold" }));
    await expect.element(box).toHaveValue("- hello");
    await userEvent.click(page.getByRole("button", { name: "Formatting" }));
    await expect.element(bar).not.toBeInTheDocument();
  });

  it("enables Send only once there is something to send", async () => {
    setup();
    await using _ = await renderAt("g:general");
    const sendButton = page.getByRole("button", { name: "Send", exact: true });
    await expect.element(sendButton).toBeDisabled();
    await userEvent.fill(page.getByRole("textbox", { name: "Message #general" }), "   ");
    await expect.element(sendButton).toBeDisabled();
    await userEvent.fill(page.getByRole("textbox", { name: "Message #general" }), "ready");
    await expect.element(sendButton).toBeEnabled();
    await userEvent.click(sendButton);
    expect(state.run).toHaveBeenCalledWith(post("ready"));
  });

  it("opens mentions from the @ button and inserts emoji from the picker", async () => {
    setup();
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "hi");
    await userEvent.click(page.getByRole("button", { name: "Mention someone" }));
    await expect.element(box).toHaveValue("hi @");
    await expect.element(page.getByRole("option", { name: "Bob" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(box).toHaveValue("hi @Bob ");
    await userEvent.click(page.getByRole("button", { name: "Insert emoji" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Search emoji" }), "rocket");
    await userEvent.keyboard("{Enter}");
    await expect.element(box).toHaveValue("hi @Bob 🚀");
  });

  it("uses the same composer in a thread, reading Reply… and offering the channel", async () => {
    setup({
      history: {
        messages: [
          {
            id: "root",
            author: BOB,
            createdAt: 1_765_000_000,
            content: "q",
            edited: false,
            attachments: [],
          },
          {
            id: "r1",
            author: ME,
            createdAt: 1_765_000_100,
            content: "a",
            edited: false,
            attachments: [],
            rootId: "root",
          },
        ],
        activity: [],
        hasMore: false,
      },
    });
    await using _ = await renderAt("g:general");
    await userEvent.click(page.getByRole("button", { name: /^1 reply/ }));
    const thread = page.getByRole("complementary", { name: "Thread" });
    const reply = thread.getByRole("textbox", { name: "Reply in thread" });
    await expect.element(reply).toHaveAttribute("placeholder", "Reply…");
    await expect.element(thread.getByRole("button", { name: "Formatting" })).toBeVisible();
    await expect.element(thread.getByRole("button", { name: "Reply", exact: true })).toBeDisabled();
    await expect.element(thread.getByRole("checkbox")).toBeVisible();
  });

  it("holds reading and clears on-screen state while viewing Files, Pins or Links tabs", async () => {
    const configs = new Map<string, unknown>([
      [
        environmentId,
        {
          settings: { pingFeatures: { files: true } },
          environment: { capabilities: {} },
        },
      ],
    ]);
    setup({ configs });
    useSidebarModeStore.getState().setMode("messaging");
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    onTestFinished(() => hasFocusSpy.mockRestore());
    await using _ = await renderAt("g:general");
    await expect.element(page.getByRole("tab", { name: "Files" })).toBeVisible();
    // Initial render on Messages tab marks read and is on screen.
    expect(isMessagingConversationOnScreen("g:general")).toBe(true);
    const initialReads = state.run.mock.calls.filter(
      (call) =>
        (call[0] as { input?: { _tag?: string } } | undefined)?.input?._tag === "setReadCursor",
    );
    expect(initialReads.length).toBeGreaterThan(0);

    // Switch to Files tab: must no longer count as on screen and must not mark new messages read.
    await userEvent.click(page.getByRole("tab", { name: "Files" }));
    await expect.element(page.getByRole("tabpanel", { name: "Files" })).toBeVisible();
    expect(isMessagingConversationOnScreen("g:general")).toBe(false);

    state.run.mockClear();
    // Pressing Escape on Files tab must not mark unread messages as read either.
    await userEvent.keyboard("{Escape}");
    const readCalls = state.run.mock.calls.filter(
      (call) =>
        (call[0] as { input?: { _tag?: string } } | undefined)?.input?._tag === "setReadCursor",
    );
    expect(readCalls).toHaveLength(0);
  });
});

describe("Ping summaries and link previews", () => {
  const modelSelection = { instanceId: "custom-2", model: "gpt-x" };
  const on = (...features: ReadonlyArray<PingFeature>) =>
    new Map(
      [...pingFeaturesOn("slashCommands", ...features)].map(([id, { settings }]) => [
        id,
        {
          settings: {
            ...settings,
            messagingLinkPreviews: true,
            textGenerationModelSelection: modelSelection,
            textGenerators: {
              "custom-2": {
                kind: "openaiCompatible",
                baseUrl: "https://llm.test/v1",
                label: "Office server",
              },
            },
          },
        },
      ]),
    );
  const message = (id: string, author: string, createdAt: number, content: string) => ({
    id,
    author,
    createdAt,
    content,
    edited: false,
    attachments: [],
  });
  const history = {
    messages: [
      message("root", BOB, 1_765_000_000, "deploy?"),
      { ...message("r1", BOB, 1_765_000_010, "after lunch"), rootId: "root" },
      message("m2", BOB, 1_765_000_020, "lunch is at noon"),
    ],
    activity: [],
    hasMore: false,
  };
  const row = (id: string, within: ParentNode = document) =>
    within.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  const isHighlighted = (element: HTMLElement | null) =>
    element?.classList.contains("bg-warning-surface") === true;

  it("summarizes from /summarize with the model it named, and opens what it cites in place", async () => {
    setup({ configs: on("summaries"), history });
    const cite = (eventId: string, createdAt: number) => ({ eventId, author: BOB, createdAt });
    state.run.mockImplementation(async (value) => ({
      _tag: "Success",
      value:
        "range" in (value as { input: object }).input
          ? {
              points: [
                { text: "The deploy waits.", messages: [cite("r1", 1_765_000_010)] },
                { text: "Lunch is at noon.", messages: [cite("m2", 1_765_000_020)] },
                { text: "Older news.", messages: [cite("gone", 1_764_000_000)] },
              ],
              messageCount: 3,
              truncated: false,
              modelSelection,
            }
          : {},
    }));
    await using _ = await renderAt("g:general");
    const box = page.getByRole("textbox", { name: "Message #general" });
    await userEvent.fill(box, "/summarize");
    await userEvent.keyboard("{Enter}");
    const dialog = page.getByRole("dialog", { name: "Summarize #general" });
    await expect
      .element(dialog.getByText(/^The messages are sent to Office server, where gpt-x writes/))
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Summarize", exact: true }));
    expect(state.run).toHaveBeenCalledWith(
      {
        environmentId,
        input: {
          conversation: { _tag: "group", groupId: "general" },
          range: { _tag: "days", days: 7 },
          modelSelection,
        },
      },
      { signal: expect.any(AbortSignal) },
    );

    // A reply opens in its thread.
    await userEvent.click(dialog.getByRole("link").nth(0));
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(box).toHaveValue("");
    const thread = page.getByRole("complementary", { name: "Thread" });
    await expect.element(thread.getByText("after lunch")).toBeVisible();
    expect(isHighlighted(row("r1", thread.element()))).toBe(true);

    // A channel message shows beside the open thread.
    await userEvent.click(page.getByRole("button", { name: "Summarize", exact: true }));
    await userEvent.click(dialog.getByRole("link").nth(1));
    await expect.poll(() => isHighlighted(row("m2"))).toBe(true);
    await expect.element(thread.getByText("after lunch")).toBeVisible();
    expect(isHighlighted(row("r1", thread.element()))).toBe(false);

    // One that isn't loaded is fetched by its link.
    await userEvent.click(page.getByRole("button", { name: "Summarize", exact: true }));
    await userEvent.click(dialog.getByRole("link").nth(2));
    await expect.element(page.getByText(/^That message is further back/)).toBeVisible();
  });

  it("stops a running summary when the conversation is left", async () => {
    setup({ configs: on("summaries"), history });
    await using _ = await renderAt("g:general");
    await userEvent.click(page.getByRole("button", { name: "Summarize", exact: true }));
    const signals: AbortSignal[] = [];
    state.run.mockImplementation((...args: ReadonlyArray<unknown>) => {
      const { signal } = (args[1] ?? {}) as { signal?: AbortSignal };
      if (signal) signals.push(signal);
      return new Promise(() => {});
    });
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Summarize", exact: true }),
    );
    await expect.element(page.getByText("Summarizing…")).toBeVisible();
    expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    document.querySelector<HTMLElement>('a[href*="g%3Adm-1"], a[href*="g:dm-1"]')!.click();
    await expect.element(page.getByRole("textbox", { name: "Message Bob" })).toBeInTheDocument();
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it.each([
    { where: "with summaries off", at: "g:general", features: [], name: "Message #general" },
    {
      where: "in a confidential DM",
      at: `c:${BOB}`,
      features: ["summaries"] as const,
      name: "Message Bob",
    },
  ])("offers no /summarize $where", async ({ at, features, name }) => {
    setup({ configs: on(...features), overview: overview({ confidentialMode: true }) });
    await using _ = await renderAt(at);
    const box = page.getByRole("textbox", { name });
    await userEvent.fill(box, "/s");
    await expect.element(page.getByRole("option", { name: /^\/search/ })).toBeVisible();
    expect(page.getByRole("option", { name: /^\/summarize/ }).elements()).toHaveLength(0);
    await userEvent.fill(box, "/summarize");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText(/There's no \/summarize command/)).toBeVisible();
    expect(page.getByRole("dialog").elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Summarize", exact: true }).elements()).toHaveLength(0);
  });

  it("offers hiding previews only where the message can still be edited", async () => {
    const mine = { messages: [message("m", ME, 1_765_000_000, "https://news.test/a")] };
    const linkPreview = {
      preview: { title: "The news", description: null, siteName: null, hasImage: false },
    };
    const hide = page.getByRole("button", { name: "Hide link previews for everyone" });
    const show = {
      configs: on("linkPreviews"),
      linkPreview,
      history: { ...mine, activity: [], hasMore: false },
    };
    setup(show);
    {
      await using _ = await renderAt("g:general");
      await expect.element(page.getByRole("link", { name: "The news" })).toBeVisible();
      expect(hide.elements()).toHaveLength(1);
    }
    const data = overview();
    setup({
      ...show,
      overview: {
        ...data,
        channels: data.channels.map((channel) => ({ ...channel, archived: true })),
      },
    });
    await using _ = await renderAt("g:general");
    await expect.element(page.getByRole("link", { name: "The news" })).toBeVisible();
    expect(hide.elements()).toHaveLength(0);
  });
});
