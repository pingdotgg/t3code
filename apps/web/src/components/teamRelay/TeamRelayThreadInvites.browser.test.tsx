import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayThreadInvite,
} from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TeamRelayInviteCard, type TeamRelayInviteHandlers } from "./TeamRelayInviteCard";
import { TeamRelayThreadPicker } from "./TeamRelayThreadInviteDialog";

const ME = "a".repeat(64);
const BOB = "b".repeat(64);
const CAROL = "c".repeat(64);
/** A fixed clock, on a minute boundary like the card's own clock. */
const NOW = 1_800_000_000;

function fixedClock(): Disposable {
  vi.setSystemTime(NOW * 1000);
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}

const overview = (patch: Partial<TeamRelayChatOverview> = {}): TeamRelayChatOverview => ({
  me: ME,
  confidentialMode: false,
  channels: [
    {
      groupId: "general",
      name: "general",
      kind: "public",
      member: true,
      members: [ME, BOB, CAROL],
      lastActivityAt: 1,
    },
  ],
  confidentialPeers: [],
  people: [
    { pubkey: ME, displayName: "Me" },
    { pubkey: BOB, displayName: "Bob" },
    { pubkey: CAROL, displayName: "Carol" },
  ],
  ...patch,
});

const invite = (patch: Partial<TeamRelayThreadInvite> = {}): TeamRelayThreadInvite => ({
  inviteId: "invite-0001",
  groupId: "t3-shared",
  level: "comment",
  scope: "conversation",
  invitees: [ME, CAROL],
  expiresAt: NOW + 3600,
  title: "Fix the login flow",
  project: "Web · feat/login",
  state: "open",
  redemptions: [],
  ...patch,
});

const message = (author: string, threadInvite: TeamRelayThreadInvite): TeamRelayChatMessage => ({
  id: "m-invite",
  author,
  createdAt: NOW - 60,
  content: "Invited this conversation to a thread in The Hub.",
  edited: false,
  attachments: [],
  threadInvite,
});

const handlers = () =>
  ({
    onJoin: vi.fn(),
    onOpenShared: vi.fn(),
    onOpenOwn: vi.fn(),
    onManage: vi.fn(),
    onRevoke: vi.fn(),
  }) satisfies TeamRelayInviteHandlers;

async function renderCard(
  author: string,
  value: TeamRelayThreadInvite,
  view: TeamRelayChatOverview = overview(),
  on = handlers(),
) {
  const screen = await render(
    <TeamRelayInviteCard
      message={message(author, value)}
      invite={value}
      overview={view}
      handlers={on}
      busy={false}
    />,
    { router: false },
  );
  return { screen, on, card: page.getByRole("group", { name: "The Hub thread invite" }) };
}

describe("TeamRelayInviteCard", () => {
  it("lets an invitee join, with the title, project and level", async () => {
    using _clock = fixedClock();
    const { screen, on, card } = await renderCard(BOB, invite());
    await using _ = screen;
    await expect.element(card.getByText("Fix the login flow")).toBeVisible();
    await expect.element(card.getByText("Web · feat/login")).toBeVisible();
    await expect.element(card.getByText("View & comment")).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Join" }));
    expect(on.onJoin).toHaveBeenCalledOnce();
  });

  it("shows the owner who joined, and offers open, manage and revoke", async () => {
    using _clock = fixedClock();
    const value = invite({
      threadId: ThreadId.make("thread-1"),
      redemptions: [{ pubkey: CAROL, requestedAt: NOW - 30, outcome: "joined" }],
    });
    const { screen, on, card } = await renderCard(ME, value);
    await using _ = screen;
    await expect.element(card.getByText("1 joined.", { exact: false })).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Open in Code" }));
    expect(on.onOpenOwn).toHaveBeenCalledWith("thread-1");
    await userEvent.click(card.getByRole("button", { name: "Manage access" }));
    expect(on.onManage).toHaveBeenCalledWith("thread-1");
    await userEvent.click(card.getByRole("button", { name: "Revoke" }));
    expect(on.onRevoke).toHaveBeenCalledWith(value);
  });

  it("hides the title from someone a subset invite left out", async () => {
    using _clock = fixedClock();
    const value = invite({ scope: "people", invitees: [CAROL] });
    const { title: _title, project: _project, ...sealed } = value;
    const { screen, card } = await renderCard(BOB, sealed);
    await using _ = screen;
    await expect
      .element(card.getByText("Shared with some people in this conversation."))
      .toBeVisible();
    expect(card.getByText("Fix the login flow").elements()).toHaveLength(0);
    expect(card.getByRole("button").elements()).toHaveLength(0);
  });

  it("opens the shared thread once joined", async () => {
    using _clock = fixedClock();
    const view = overview({
      channels: [
        ...overview().channels,
        {
          groupId: "t3-shared",
          name: "Fix the login flow",
          kind: "t3_thread",
          member: true,
          members: [ME, BOB],
          level: "comment",
          lastActivityAt: 1,
        },
      ],
    });
    const { screen, on, card } = await renderCard(BOB, invite(), view);
    await using _ = screen;
    await userEvent.click(card.getByRole("button", { name: "Open thread" }));
    expect(on.onOpenShared).toHaveBeenCalledWith("t3-shared");
  });

  it.each([
    ["expired", invite({ expiresAt: NOW - 3600 }), "This invite expired."],
    ["revoked", invite({ state: "revoked" }), "Bob withdrew this invite."],
    ["deleted", invite({ state: "deleted" }), "This thread was deleted."],
    [
      "removed",
      invite({ redemptions: [{ pubkey: ME, outcome: "removed" }] }),
      "Bob removed you from this thread.",
    ],
  ])("shows a %s invite closed, with no Join", async (_state, value, text) => {
    using _clock = fixedClock();
    const { screen, card } = await renderCard(BOB, value);
    await using _ = screen;
    await expect.element(card.getByText(text)).toBeVisible();
    expect(card.getByRole("button", { name: "Join" }).elements()).toHaveLength(0);
  });

  it("waits for the owner's copy of The Hub after asking, and can ask again when refused", async () => {
    using _clock = fixedClock();
    const pending = await renderCard(
      BOB,
      invite({ redemptions: [{ pubkey: ME, requestedAt: NOW - 5 }] }),
    );
    await expect
      .element(pending.card.getByRole("button", { name: "Waiting for the owner" }))
      .toBeDisabled();
    await pending.screen[Symbol.asyncDispose]();
    const refused = await renderCard(
      BOB,
      invite({
        redemptions: [{ pubkey: ME, requestedAt: NOW - 5, outcome: "refused", reason: "expired" }],
      }),
    );
    await using _ = refused.screen;
    await expect.element(refused.card.getByText("Couldn't join: expired")).toBeVisible();
    await userEvent.click(refused.card.getByRole("button", { name: "Ask again" }));
    expect(refused.on.onJoin).toHaveBeenCalledOnce();
  });
});

const shell = (id: string, patch: Record<string, unknown> = {}) =>
  ({
    environmentId: "laptop",
    id: ThreadId.make(id),
    projectId: "p1",
    title: `Thread ${id}`,
    branch: null,
    pinnedAt: null,
    updatedAt: "2026-12-10T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    interactionMode: "default",
    latestRun: null,
    runtime: null,
    remoteWorking: false,
    ...patch,
  }) as unknown as Parameters<typeof TeamRelayThreadPicker>[0]["threads"][number];

describe("TeamRelayThreadPicker", () => {
  it("groups threads, marks working and shared ones, leaves bots out, and searches", async () => {
    using _clock = fixedClock();
    const onPick = vi.fn();
    await using _ = await render(
      <TeamRelayThreadPicker
        threads={[
          shell("pinned", { title: "Pinned work", pinnedAt: "2026-12-11T00:00:00.000Z" }),
          shell("busy", { title: "Busy work", remoteWorking: true }),
          shell("thread:bot:x", { title: "Bot thread" }),
          shell("api", { title: "Api thread", projectId: "p2", branch: "feat/api" }),
        ]}
        projects={[
          { id: "p1", title: "Web", bots: false },
          { id: "p2", title: "Api", bots: false },
        ]}
        shared={new Set(["pinned"])}
        onPick={onPick}
      />,
      { router: false },
    );
    const pinned = page.getByRole("group", { name: "Pinned" });
    await expect.element(pinned.getByText("Pinned work")).toBeVisible();
    await expect.element(pinned.getByText("Shared")).toBeVisible();
    const working = page.getByRole("group", { name: "Working now" });
    await expect.element(working.getByText("Busy work")).toBeVisible();
    await expect.element(working.getByText("Working")).toBeVisible();
    expect(page.getByText("Bot thread").elements()).toHaveLength(0);

    await userEvent.click(page.getByRole("combobox", { name: "Group threads" }));
    await userEvent.click(page.getByRole("option", { name: "By project" }));
    await expect
      .element(page.getByRole("group", { name: "Api" }).getByText("Api thread"))
      .toBeVisible();

    await userEvent.fill(page.getByRole("searchbox", { name: "Search threads" }), "feat/api");
    const matches = page.getByRole("group", { name: "Matches" });
    await expect.element(matches.getByText("Api thread")).toBeVisible();
    expect(matches.getByText("Busy work").elements()).toHaveLength(0);
    await userEvent.click(matches.getByRole("button", { name: /Api thread/ }));
    expect(onPick).toHaveBeenCalledWith("api");
  });
});
