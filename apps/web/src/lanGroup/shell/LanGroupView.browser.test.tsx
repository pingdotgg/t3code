import type {
  LanGroupCommand,
  LanGroupCommandResult,
  LanGroupId,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupMessageId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { SidebarProvider } from "../../components/ui/sidebar";
import { createFakeLanGroupClient } from "../client/fakeClient";
import { setLanGroupClientForTesting } from "../client/hooks";
import { LanGroupHttpError } from "./browserClient";
import { useLanGroupStream } from "./groupStreams";
import { LanGroupBrowserAppPage } from "./LanGroupBrowserPages";
import { LanGroupSidebarSection } from "./LanGroupSidebarSection";
import { LanGroupView } from "./LanGroupView";
import { readMessageFocus, requestMessageFocus } from "./mentionAlerts";

const GROUP = "group-export" as LanGroupId;
const LISI = "member-lisi" as LanGroupMemberId;
const XIAOWANG = "member-xiaowang" as LanGroupMemberId;

const note: LanGroupMessage = {
  id: "msg-note" as LanGroupMessageId,
  seq: 5,
  author: { type: "system" },
  text: "The group owner renamed the group.",
  mentions: [],
  replyTo: null,
  card: null,
  createdAt: "2026-12-04T01:21:00.000Z",
  updatedAt: "2026-12-04T01:21:00.000Z",
};

/**
 * The prototype's group, seen as `who`, for one test. Commands of the `hold` types wait for
 * `release()`; `onError` reaches the stream's error callback.
 */
function fakeGroup(who: "zhangsan" | "lisi", hold: ReadonlyArray<LanGroupCommand["type"]> = []) {
  localStorage.setItem("t3.lanGroup.fakeAs", who);
  const fake = createFakeLanGroupClient();
  localStorage.removeItem("t3.lanGroup.fakeAs");
  const held: Array<() => void> = [];
  let failStream: (error: unknown) => void = () => undefined;
  const command = vi.fn(
    (groupId: LanGroupId, next: LanGroupCommand): Promise<LanGroupCommandResult> =>
      hold.includes(next.type)
        ? new Promise((resolve) => held.push(() => resolve(fake.command(groupId, next))))
        : fake.command(groupId, next),
  );
  setLanGroupClientForTesting({
    ...fake,
    command,
    subscribeGroup: (groupId, onItem, onError) => {
      failStream = onError ?? (() => undefined);
      // A note from T3 Code among the messages, as hosts write for some changes.
      return fake.subscribeGroup(groupId, (item) =>
        onItem(
          item.type === "snapshot"
            ? {
                ...item,
                snapshot: {
                  ...item.snapshot,
                  messages: [...item.snapshot.messages, note].toSorted((a, b) => a.seq - b.seq),
                },
              }
            : item,
        ),
      );
    },
  });
  return {
    command,
    calls: (type: LanGroupCommand["type"]) =>
      command.mock.calls.map(([, sent]) => sent).filter((sent) => sent.type === type),
    release: () => {
      for (const resolve of held.splice(0)) resolve();
    },
    failStream: (error: unknown) => failStream(error),
    [Symbol.dispose]: () => setLanGroupClientForTesting(null),
  };
}

function Group({ height = "h-[640px]" }: { readonly height?: string }) {
  const { view } = useLanGroupStream(GROUP);
  return (
    <div className={`flex w-[1100px] flex-col ${height}`}>
      <LanGroupView groupId={GROUP} view={view} surface="browser" />
    </div>
  );
}

const textbox = () => page.getByRole("textbox", { name: "Group message" });

describe("LanGroupView", () => {
  it("marks unread messages, the one that mentions me, and shows notes from T3 Code", async () => {
    using _group = fakeGroup("zhangsan");
    await using screen = await render(<Group />);
    await expect.element(screen.getByRole("separator")).toHaveTextContent("New messages");
    const mention = screen.getByRole("article", { name: "李四 mentioned you" });
    await expect.element(mention).toMatchTextContent(/@张三 导出字段按这三列可以吗？/);
    await expect.element(screen.getByText("@张三", { exact: true })).toBeInTheDocument();
    await expect.element(screen.getByText(note.text)).toBeVisible();
    await expect
      .element(screen.getByRole("tab", { name: "Chat" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("marks messages read only once the newest is on screen", async () => {
    using group = fakeGroup("zhangsan");
    await using screen = await render(<Group height="h-[320px]" />);
    await expect.element(screen.getByRole("separator")).toBeVisible();
    // The page in front, but the chat still at the unread divider.
    await textbox().click();
    await expect.element(textbox()).toHaveFocus();
    expect(group.calls("read.mark")).toEqual([]);
    const scroller = screen.getByRole("region", { name: "Chat" }).element().firstElementChild!;
    scroller.scrollTop = scroller.scrollHeight;
    await vi.waitFor(() =>
      expect(group.calls("read.mark")).toEqual([{ type: "read.mark", seq: 9 }]),
    );
  });

  it("sends the mentions picked from the @ list, and replies", async () => {
    using group = fakeGroup("zhangsan", ["message.send"]);
    await using screen = await render(<Group />);
    await userEvent.type(textbox(), "Hi @Gro");
    await expect
      .element(page.getByRole("option", { name: "Group AI" }))
      .toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Enter}");
    await expect.element(textbox()).toHaveValue("Hi @Group AI ");
    await userEvent.type(textbox(), "please{Enter}");
    await vi.waitFor(() =>
      expect(group.calls("message.send")).toEqual([
        {
          type: "message.send",
          text: "Hi @Group AI please",
          mentions: [{ type: "group-ai" }],
          replyTo: null,
          mentionSpans: [{ mention: { type: "group-ai" }, start: 3, end: 12 }],
        },
      ]),
    );
    group.release();
    await expect.element(screen.getByText("@Group AI", { exact: true })).toBeInTheDocument();

    // A reply sent to 小王 does not clear the reply to 李四 chosen while it was on its way.
    await screen.getByRole("button", { name: "Reply to 小王" }).click();
    await expect.element(screen.getByText("Replying to 小王")).toBeInTheDocument();
    await userEvent.type(textbox(), "OK{Enter}");
    await screen.getByRole("button", { name: "Reply to 李四" }).last().click();
    group.release();
    await vi.waitFor(() =>
      expect(group.calls("message.send").at(-1)).toEqual({
        type: "message.send",
        text: "OK",
        mentions: [],
        replyTo: "msg-2",
      }),
    );
    await expect.element(screen.getByText("Replying to 李四")).toBeInTheDocument();
  });

  it("opens the chat at a message a notification asks for", async () => {
    using _group = fakeGroup("zhangsan");
    await using screen = await render(<Group />);
    await screen.getByRole("tab", { name: "Group board" }).click();
    await act(() => requestMessageFocus(GROUP, "msg-2" as LanGroupMessageId));
    await expect
      .element(screen.getByRole("tab", { name: "Chat" }))
      .toHaveAttribute("aria-selected", "true");
    await vi.waitFor(() =>
      expect(
        screen.container
          .querySelector('[data-message-id="msg-2"]')
          ?.getAttribute("data-highlighted"),
      ).toBe("true"),
    );
    expect(readMessageFocus()).toBeNull();
  });

  it("lets the owner manage the group and shows others the same settings read-only", async () => {
    using owner = fakeGroup("zhangsan", ["group.update"]);
    await using ownerScreen = await render(<Group />);
    await ownerScreen.getByRole("tab", { name: "Settings & invite" }).click();
    await expect
      .element(ownerScreen.getByRole("textbox", { name: "Invite link" }))
      .toHaveValue(expect.stringContaining("/lan-group/join#code=demo"));
    await expect.element(ownerScreen.getByRole("button", { name: "Remove 李四" })).toBeVisible();
    // Two quick ticks: the second builds on the first, and they reach the host in order.
    await ownerScreen.getByRole("checkbox", { name: "小王" }).click();
    await ownerScreen.getByRole("checkbox", { name: "李四" }).click();
    await expect.element(ownerScreen.getByRole("checkbox", { name: "李四" })).not.toBeChecked();
    await expect.element(ownerScreen.getByRole("checkbox", { name: "小王" })).toBeChecked();
    owner.release();
    await vi.waitFor(() => expect(owner.calls("group.update")).toHaveLength(2));
    owner.release();
    expect(owner.calls("group.update")).toEqual([
      { type: "group.update", directCommanders: [LISI, XIAOWANG] },
      { type: "group.update", directCommanders: [XIAOWANG] },
    ]);
    await ownerScreen.unmount();

    using _member = fakeGroup("lisi");
    await using memberScreen = await render(<Group />);
    await memberScreen.getByRole("tab", { name: "Settings & invite" }).click();
    await expect
      .element(memberScreen.getByText(/Only the group owner can share the invite link/))
      .toBeVisible();
    await expect.element(memberScreen.getByText("张三, 李四")).toBeVisible();
    expect(memberScreen.getByRole("button", { name: /^Remove / }).elements()).toHaveLength(0);
  });
});

describe("LanGroupBrowserAppPage", () => {
  it("replaces the group with a notice once the browser is no longer a member", async () => {
    using group = fakeGroup("zhangsan");
    localStorage.setItem("t3.lanGroup.browserGroupId", GROUP);
    using _stored = {
      [Symbol.dispose]: () => localStorage.removeItem("t3.lanGroup.browserGroupId"),
    };
    await using screen = await render(<LanGroupBrowserAppPage />);
    await expect.element(textbox()).toBeVisible();
    await act(() =>
      group.failStream(
        new LanGroupHttpError({ status: 401, code: "unauthorized", message: "gone" }),
      ),
    );
    await expect.element(screen.getByText("You are no longer in this group")).toBeVisible();
    expect(textbox().elements()).toHaveLength(0);
  });
});

describe("LanGroupSidebarSection", () => {
  it("lists groups with their unread and @ marks and the AI requests waiting", async () => {
    using _group = fakeGroup("zhangsan");
    await using screen = await render(
      <SidebarProvider defaultOpen>
        <LanGroupSidebarSection />
      </SidebarProvider>,
    );
    await expect
      .element(screen.getByRole("button", { name: "导出改造小组, 3 unread, you were mentioned" }))
      .toMatchTextContent(/@3$/);
    await expect
      .element(screen.getByRole("button", { name: "One AI request waits for you" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Create or join a group" }).click();
    await page.getByRole("menuitem", { name: "Join with an invite link" }).click();
    await page.getByRole("textbox", { name: "Invite link" }).fill("https://example.com/nope");
    await page.getByRole("textbox", { name: "Your name in the group" }).fill("王五");
    await page.getByRole("button", { name: "Join group" }).click();
    await expect.element(page.getByRole("alert")).toMatchTextContent(/not a group invite link/);
  });
});
