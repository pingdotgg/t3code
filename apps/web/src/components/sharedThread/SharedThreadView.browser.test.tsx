import { RegistryContext } from "@effect/atom-react";
import type { TeamRelayChatAction, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  BRYANT_PUBKEY,
  createSidebarTestRegistry,
  makeTestStatus,
  ME_PUBKEY,
  TEST_ENV_ID,
} from "../sidebar/sidebarTestFixtures";
import { SidebarSharedThreads } from "../sidebar/SidebarSharedThreads";
import { SidebarInset, SidebarProvider } from "../ui/sidebar";
import { SharedThreadView } from "./SharedThreadView";

const AT = 1_765_000_000;

const says = (id: string, at: number, role: "user" | "assistant", text: string) => ({
  id: `event-${id}`,
  author: BRYANT_PUBKEY,
  createdAt: at,
  activity: { _tag: "message" as const, messageId: id, role, text, truncated: false },
});

const overview = (level: "view" | "prompt"): TeamRelayChatOverview => ({
  me: ME_PUBKEY,
  confidentialMode: false,
  channels: [
    {
      groupId: "t3-abc",
      name: "Fix the login bug",
      kind: "t3_thread",
      member: true,
      members: [BRYANT_PUBKEY],
      level,
      owner: false,
      hostOnline: true,
      lastActivityAt: AT,
    },
  ],
  confidentialPeers: [],
  people: [
    { pubkey: ME_PUBKEY, displayName: "Me" },
    { pubkey: BRYANT_PUBKEY, displayName: "Bryant" },
  ],
});

const open = async (level: "view" | "prompt") => {
  const actions: TeamRelayChatAction[] = [];
  await using stack = new AsyncDisposableStack();
  const { registry } = stack.use(
    createSidebarTestRegistry({
      status: makeTestStatus("member"),
      overview: overview(level),
      history: {
        messages: [
          {
            id: "c".repeat(64),
            author: BRYANT_PUBKEY,
            createdAt: AT + 2,
            content: "Have a look at this one",
            edited: false,
            attachments: [],
          },
        ],
        activity: [
          says("m-1", AT, "user", "Why does login fail?"),
          says("m-2", AT + 1, "assistant", "The session cookie is stale."),
        ],
        hasMore: false,
      },
      onChatAction: (action) => {
        actions.push(action);
        return { eventId: "d".repeat(64) };
      },
    }),
  );
  stack.use(
    await render(
      <RegistryContext value={registry}>
        <SidebarProvider>
          <aside className="w-64 shrink-0">
            <SidebarSharedThreads onNavigate={() => {}} />
          </aside>
          <SidebarInset className="h-dvh min-h-0 overflow-hidden">
            <SharedThreadView environmentId={TEST_ENV_ID} groupId="t3-abc" />
          </SidebarInset>
        </SidebarProvider>
      </RegistryContext>,
      { router: "/shared/t3-abc" },
    ),
  );
  const moved = stack.move();
  return { actions, [Symbol.asyncDispose]: () => moved.disposeAsync() };
};

it("lists a shared thread and opens it with its transcript, read-only at View", async () => {
  await using _ = await open("view");
  await expect
    .element(page.getByRole("link", { name: /Fix the login bug.*Shared by Bryant/ }))
    .toBeVisible();
  await expect.element(page.getByText("Why does login fail?")).toBeVisible();
  await expect.element(page.getByText("The session cookie is stale.")).toBeVisible();
  await expect.element(page.getByText("Have a look at this one")).toBeVisible();
  await expect.element(page.getByText("Read-only")).toBeVisible();
  expect(page.getByRole("textbox").elements()).toHaveLength(0);
});

it("messages the agent at Prompt, or the people in the thread as a comment", async () => {
  await using view = await open("prompt");
  await userEvent.fill(page.getByRole("textbox", { name: "Message the agent" }), "add a test");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(/^Sending to Bryant's copy of The Hub/)).toBeVisible();
  expect(view.actions).toContainEqual({
    _tag: "threadAction",
    groupId: "t3-abc",
    action: "send_prompt",
    text: "add a test",
  });

  await userEvent.click(page.getByRole("button", { name: "Comment", exact: true }));
  await userEvent.fill(page.getByRole("textbox", { name: "Comment on this thread" }), "thanks");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => view.actions)
    .toContainEqual(
      expect.objectContaining({ _tag: "post", groupId: "t3-abc", content: "thanks" }),
    );
});
