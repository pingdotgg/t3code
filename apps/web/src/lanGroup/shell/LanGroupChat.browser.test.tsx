import {
  type LanGroupAttachmentId,
  type LanGroupCommand,
  type LanGroupCommandResult,
  LanGroupError,
  type LanGroupId,
  type LanGroupMessage,
  type LanGroupMessageId,
} from "@t3tools/contracts";
import { assert, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { createFakeLanGroupClient } from "../client/fakeClient";
import { setLanGroupClientForTesting } from "../client/hooks";
import { useLanGroupStream } from "./groupStreams";
import { LanGroupView } from "./LanGroupView";

const GROUP = "group-export" as LanGroupId;

const withFiles: LanGroupMessage = {
  id: "msg-files" as LanGroupMessageId,
  seq: 5,
  author: { type: "member", memberId: "member-lisi" as never },
  text: "**导出** 看 [文档](https://example.com/doc)",
  mentions: [],
  replyTo: null,
  card: null,
  attachments: [
    {
      id: "att-shot" as LanGroupAttachmentId,
      name: "shot.png",
      mimeType: "image/png",
      bytes: 2048,
    },
    { id: "att-log" as LanGroupAttachmentId, name: "log.txt", mimeType: "text/plain", bytes: 10 },
  ],
  createdAt: "2026-12-04T01:21:00.000Z",
  updatedAt: "2026-12-04T01:21:00.000Z",
};

type Handler = (
  command: LanGroupCommand,
  requestId: string | undefined,
) => Promise<LanGroupCommandResult> | null;

/** The prototype's group as 张三, on the browser page, with `handle` answering some commands. */
function group(handle: Handler = () => null) {
  const fake = createFakeLanGroupClient();
  const command = vi.fn(
    (groupId: LanGroupId, next: LanGroupCommand, requestId?: string) =>
      handle(next, requestId) ?? fake.command(groupId, next),
  );
  setLanGroupClientForTesting({
    ...fake,
    kind: "browser",
    command,
    subscribeGroup: (groupId, onItem, onError) =>
      fake.subscribeGroup(
        groupId,
        (item) =>
          onItem(
            item.type === "snapshot"
              ? {
                  ...item,
                  snapshot: {
                    ...item.snapshot,
                    messages: [...item.snapshot.messages, withFiles].toSorted(
                      (a, b) => a.seq - b.seq,
                    ),
                  },
                }
              : item,
          ),
        onError,
      ),
  });
  return {
    sent: (type: LanGroupCommand["type"]) =>
      command.mock.calls.filter(([, next]) => next.type === type),
    [Symbol.dispose]: () => {
      setLanGroupClientForTesting(null);
      localStorage.clear();
    },
  };
}

function Group() {
  const { view } = useLanGroupStream(GROUP);
  return (
    <div className="flex h-[720px] w-[1100px] flex-col">
      <LanGroupView groupId={GROUP} view={view} surface="browser" />
    </div>
  );
}

const textbox = () => page.getByRole("textbox", { name: "Group message" });
const fileInput = () =>
  document.querySelector<HTMLInputElement>('form[aria-label="Write a message"] input[type=file]')!;

describe("LanGroupChat", () => {
  it("shows Markdown with safe links, image thumbnails that open large, and files to download", async () => {
    using _group = group();
    await using screen = await render(<Group />);
    const article = screen.container.querySelector('[data-message-id="msg-files"]')!;
    await vi.waitFor(() => expect(article.querySelector("strong")?.textContent).toBe("导出"));
    const link = article.querySelector("a")!;
    expect([link.getAttribute("target"), link.getAttribute("rel")]).toEqual([
      "_blank",
      "noopener noreferrer",
    ]);
    await expect.element(screen.getByRole("button", { name: "Download log.txt" })).toBeVisible();
    await screen.getByRole("button", { name: "Enlarge shot.png" }).click();
    const dialog = page.getByRole("dialog", { name: "shot.png" });
    await expect.element(dialog).toBeVisible();
    expect(dialog.element().querySelector("img")?.getAttribute("src")).toBe(
      "/lan-group/v1/attachments/att-shot?group=group-export",
    );
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  });
});

describe("LanGroupComposer", () => {
  it("uploads a picked file, retries it with the same request id, and sends it alone", async () => {
    let uploads = 0;
    using sent = group((command) => {
      if (command.type !== "attachment.upload") return null;
      uploads += 1;
      return uploads === 1
        ? Promise.reject(new Error("The connection dropped."))
        : Promise.resolve({ attachmentId: "att-new" as LanGroupAttachmentId });
    });
    await using screen = await render(<Group />);
    await expect.element(textbox()).toBeVisible();
    await userEvent.upload(fileInput(), new File(["hello"], "notes.txt", { type: "text/plain" }));
    await screen.getByRole("button", { name: "Try uploading notes.txt again" }).click();
    await vi.waitFor(() => expect(sent.sent("attachment.upload")).toHaveLength(2));
    const [first, second] = sent.sent("attachment.upload");
    expect(first?.[1]).toMatchObject({
      type: "attachment.upload",
      name: "notes.txt",
      mimeType: "text/plain",
      base64: btoa("hello"),
      purpose: "message",
    });
    expect(second?.[2]).toBe(first?.[2]);
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    await textbox().click();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(sent.sent("message.send").map(([, command]) => command)).toEqual([
        { type: "message.send", text: "", mentions: [], replyTo: null, attachmentIds: ["att-new"] },
      ]),
    );
    await expect
      .element(screen.getByRole("list", { name: "Files to send" }))
      .not.toBeInTheDocument();
  });

  it("keeps the draft for the group when the chat closes and opens again, until it is sent", async () => {
    using sent = group();
    const first = await render(<Group />);
    await userEvent.type(textbox(), "Hi @Gro");
    await userEvent.keyboard("{Enter}");
    await userEvent.type(textbox(), "look at this");
    await first.unmount();

    await using screen = await render(<Group />);
    await expect.element(textbox()).toHaveValue("Hi @Group AI look at this");
    await textbox().click();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(sent.sent("message.send").map(([, command]) => command)).toEqual([
        {
          type: "message.send",
          text: "Hi @Group AI look at this",
          mentions: [{ type: "group-ai" }],
          replyTo: null,
          mentionSpans: [{ mention: { type: "group-ai" }, start: 3, end: 12 }],
        },
      ]),
    );
    await expect.element(textbox()).toHaveValue("");
    await screen.unmount();
    await using again = await render(<Group />);
    await expect.element(again.getByRole("textbox", { name: "Group message" })).toHaveValue("");
  });

  it("asks how to run the steps when a message hands work to several AIs and people", async () => {
    using sent = group();
    await using screen = await render(<Group />);
    await userEvent.type(textbox(), "@李四's");
    await userEvent.keyboard("{Enter}");
    await userEvent.type(textbox(), "改导出代码，做完后 @小");
    await userEvent.keyboard("{Enter}");
    await userEvent.type(textbox(), "验收");
    await userEvent.keyboard("{Enter}");
    const steps = screen.getByRole("region", { name: "Steps this message hands out" });
    await expect.element(steps).toBeVisible();
    expect(sent.sent("message.send")).toEqual([]);
    await expect
      .element(screen.getByRole("textbox", { name: "Title of step 1" }))
      .toHaveValue("改导出代码");
    await screen.getByRole("textbox", { name: "Title of step 2" }).fill("验收导出");
    await screen.getByRole("button", { name: "At the same time" }).click();
    await screen.getByRole("button", { name: "Send with these steps" }).click();
    await vi.waitFor(() => expect(sent.sent("message.send")).toHaveLength(1));
    const command = sent.sent("message.send")[0]![1];
    assert(command.type === "message.send");
    expect(command.mentionSpans?.map((span) => command.text.slice(span.start, span.end))).toEqual([
      "@李四's AI",
      "@小王",
    ]);
    expect(command).toMatchObject({
      text: "@李四's AI 改导出代码，做完后 @小王 验收",
      mentions: [
        { type: "member-ai", memberId: "member-lisi" },
        { type: "member", memberId: "member-xiaowang" },
      ],
      workPlan: {
        mode: "parallel",
        steps: [
          {
            assignee: { type: "member-ai", memberId: "member-lisi" },
            title: "改导出代码",
            details: "改导出代码",
          },
          {
            assignee: { type: "member", memberId: "member-xiaowang" },
            title: "验收导出",
            details: "验收",
          },
        ],
      },
    });
    await expect.element(steps).not.toBeInTheDocument();
  });

  it("explains an unreachable group owner and keeps the message to send again", async () => {
    using _group = group((command) =>
      command.type === "message.send"
        ? Promise.reject(
            new LanGroupError({
              message: "The group's computer could not be reached.",
              code: "unreachable",
            }),
          )
        : null,
    );
    await using screen = await render(<Group />);
    await userEvent.type(textbox(), "Anyone there?{Enter}");
    await expect
      .element(screen.getByText(/Could not reach the group owner's computer/))
      .toBeVisible();
    await expect.element(screen.getByText(/different Wi-Fi or network/)).toBeVisible();
    await expect
      .element(screen.getByText(/open the group's invite link in a browser/))
      .toBeVisible();
    await expect.element(textbox()).toHaveValue("Anyone there?");
  });
});
