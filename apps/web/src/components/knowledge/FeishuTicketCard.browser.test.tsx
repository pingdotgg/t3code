import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FeishuTicketCard } from "./FeishuIntakePanel";

it("offers the Feishu reference, screenshot, and thread conversion from a ticket", async () => {
  const id = "fsh_12345678901234567890123456789012";
  const onInsert = vi.fn();
  const onOpen = vi.fn();
  await using screen = await render(
    <FeishuTicketCard
      ticket={{
        id,
        messageId: "om_ticket",
        chatId: "oc_product",
        chatType: "group",
        senderId: "ou_requester",
        senderName: null,
        text: "How does checkout work?",
        attachments: [
          {
            imageKey: "img_checkout",
            name: "Checkout.png",
            url: "https://example.test/checkout.png",
          },
        ],
        status: "answered",
        replyText: "The checkout service uses the payment ledger.",
        projectId: ProjectId.make("billing"),
        spawnedThreadId: null,
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:01:00.000Z",
      }}
      canStart
      busy={false}
      onInsert={onInsert}
      onOpen={onOpen}
    />,
  );
  await expect.element(screen.getByText("#fsh_123456")).toHaveAttribute("title", "#" + id);
  await expect
    .element(screen.getByText("The checkout service uses the payment ledger."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Checkout.png" }))
    .toHaveAttribute("href", "https://example.test/checkout.png");
  await userEvent.click(screen.getByRole("button", { name: "Reference" }));
  expect(onInsert).toHaveBeenCalledExactlyOnceWith("Feishu #fsh_123456", "pipeline://feishu/" + id);
  await userEvent.click(screen.getByRole("button", { name: "Start multi-repo thread" }));
  expect(onOpen).toHaveBeenCalledTimes(1);
});
