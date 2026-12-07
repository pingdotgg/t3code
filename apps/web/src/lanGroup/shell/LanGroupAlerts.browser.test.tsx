import type {
  LanGroupId,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupMessageId,
  LanGroupStreamItem,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { SidebarProvider } from "../../components/ui/sidebar";
import { createFakeLanGroupClient } from "../client/fakeClient";
import { setLanGroupClientForTesting } from "../client/hooks";
import { LanGroupMentionNotifier } from "./LanGroupMentionNotifier";
import { LanGroupSidebarSection } from "./LanGroupSidebarSection";
import { holdViewedGroup, readMessageFocus } from "./mentionAlerts";

const GROUP = "group-export" as LanGroupId;
const ZHANGSAN = "member-zhangsan" as LanGroupMemberId;
const LISI = "member-lisi" as LanGroupMemberId;

vi.mock(import("../../hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    getClientSettings: () => ({
      ...actual.getClientSettings(),
      notificationMode: "off" as const,
      inAppNotificationsEnabled: true,
    }),
  };
});

// Alerts remember message ids across mounts, so each test's messages get their own.
let groupsMade = 0;

/** The prototype group as 张三, with a hand on its stream to send events in. */
function liveGroup() {
  groupsMade += 1;
  const prefix = `msg-live-${groupsMade}`;
  const fake = createFakeLanGroupClient();
  let onItem: (item: LanGroupStreamItem) => void = () => undefined;
  let seq = 0;
  setLanGroupClientForTesting({
    ...fake,
    subscribeGroup: (groupId, next, onError) => {
      onItem = (item) => {
        if (item.type === "snapshot") seq = item.snapshot.lastSeq;
        next(item);
      };
      return fake.subscribeGroup(groupId, onItem, onError);
    },
  });
  const send = (item: LanGroupStreamItem) => act(() => onItem(item));
  return {
    send,
    post: async (text: string, extra: Partial<LanGroupMessage> = {}) => {
      seq += 1;
      const message: LanGroupMessage = {
        id: `${prefix}-${seq}` as LanGroupMessageId,
        seq,
        author: { type: "member", memberId: LISI },
        text,
        mentions: [],
        replyTo: null,
        card: null,
        createdAt: "2026-12-04T02:00:00.000Z",
        updatedAt: "2026-12-04T02:00:00.000Z",
        ...extra,
      };
      await send({
        type: "event",
        envelope: { seq, event: { type: "message.upserted", message } },
      });
      return message.id;
    },
    [Symbol.dispose]: () => {
      setLanGroupClientForTesting(null);
      localStorage.removeItem("t3code:lan-group:mentions-only");
      localStorage.removeItem("t3code:sidebar:lan-groups-collapsed");
    },
  };
}

/** The app window has focus, so alerts show in the app rather than on the desktop. */
function windowInFront() {
  const spy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  return { [Symbol.dispose]: () => spy.mockRestore() };
}

/**
 * Runs `run` as if a few seconds ago, so a stream it connects has been live for a while: what
 * arrives in the first moments after (re)connecting is the host catching up.
 */
async function backdated<T>(run: () => Promise<T>): Promise<T> {
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 5_000);
  try {
    return await run();
  } finally {
    now.mockRestore();
  }
}

const toasts = () => page.getByRole("region", { name: "Group messages" }).getByRole("dialog");

describe("LanGroupMentionNotifier", () => {
  it("pops new messages bottom-right, one toast per run, and opens the chat at the first", async () => {
    using _focus = windowInFront();
    using group = liveGroup();
    const onOpen = vi.fn();
    await using _screen = await backdated(() =>
      render(<LanGroupMentionNotifier groupIds={[GROUP]} onOpen={onOpen} />),
    );
    const first = await group.post("Shipped the **export**, see [the PR](https://example.test)");
    await expect
      .element(toasts())
      .toHaveTextContent("李四导出改造小组Shipped the export, see the PR");
    await group.post("", {
      attachments: [
        {
          id: "att-1" as never,
          name: "orders.xlsx",
          mimeType: "application/vnd.ms-excel",
          bytes: 10,
        },
      ],
    });
    // A progress card moving on is not news.
    await group.post("", {
      author: { type: "member-ai", memberId: LISI },
      card: { type: "task-progress", taskId: "task-tests" as LanGroupTaskId },
    });
    await expect
      .element(toasts())
      .toHaveTextContent("2 new messages导出改造小组李四: [File] orders.xlsx");
    expect(toasts().elements()).toHaveLength(1);
    await toasts()
      .getByRole("button", { name: /2 new messages/ })
      .click();
    expect(onOpen).toHaveBeenCalledWith(GROUP);
    expect(readMessageFocus()).toMatchObject({ groupId: GROUP, messageId: first });
    await expect.element(toasts()).not.toBeInTheDocument();
  });

  it("stays quiet for the group on screen, for caught-up messages, and outside @ when asked", async () => {
    using _focus = windowInFront();
    using group = liveGroup();
    await using _screen = await backdated(() =>
      render(<LanGroupMentionNotifier groupIds={[GROUP]} onOpen={() => undefined} />),
    );
    const release = holdViewedGroup(GROUP);
    await group.post("Seen on screen");
    release();
    await group.send({ type: "connection", state: "reconnecting" });
    await group.send({ type: "connection", state: "connected" });
    await group.post("Caught up after the reconnect");
    await group.send({ type: "connection", state: "reconnecting" });
    await backdated(() => group.send({ type: "connection", state: "connected" }));
    await group.post("Live again");
    await expect.element(toasts()).toHaveTextContent("李四导出改造小组Live again");
    expect(toasts().elements()).toHaveLength(1);
    await toasts().getByRole("button", { name: "Dismiss notification" }).click();
    await expect.element(toasts()).not.toBeInTheDocument();

    localStorage.setItem("t3code:lan-group:mentions-only", JSON.stringify([GROUP]));
    await group.post("Not for me");
    await group.post("@张三 can you check?", {
      mentions: [{ type: "member", memberId: ZHANGSAN }],
    });
    await expect
      .element(toasts())
      .toHaveTextContent("李四 mentioned you导出改造小组@张三 can you check?");
    expect(toasts().elements()).toHaveLength(1);
  });
});

describe("LanGroupSidebarSection folding", () => {
  it("folds the groups away, keeps their marks on the title, and remembers it", async () => {
    using _group = liveGroup();
    const ui = (
      <SidebarProvider defaultOpen>
        <LanGroupSidebarSection />
      </SidebarProvider>
    );
    const screen = await render(ui);
    const toggle = screen.getByRole("button", { name: "LAN groups", exact: true });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await toggle.click();
    const folded = screen.getByRole("button", {
      name: "LAN groups, 3 unread, you were mentioned, one AI request waits for you",
    });
    await expect.element(folded).toHaveAttribute("aria-expanded", "false");
    await expect.element(folded).toHaveTextContent("LAN groups@31");
    expect(screen.getByRole("button", { name: /导出改造小组/ }).elements()).toHaveLength(0);

    // The + menu works without unfolding.
    await screen.getByRole("button", { name: "Create or join a group" }).click();
    await expect.element(page.getByRole("menuitem", { name: "Create a group" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(folded).toHaveAttribute("aria-expanded", "false");

    await screen.unmount();
    await screen[Symbol.asyncDispose]();
    await using again = await render(ui);
    const stillFolded = again.getByRole("button", { name: /^LAN groups, / });
    await expect.element(stillFolded).toHaveAttribute("aria-expanded", "false");
    stillFolded.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(again.getByRole("button", { name: "LAN groups", exact: true }))
      .toHaveAttribute("aria-expanded", "true");
    await expect
      .element(again.getByRole("button", { name: "导出改造小组, 3 unread, you were mentioned" }))
      .toBeVisible();
  });
});
