import { KIN_BILLS } from "@t3tools/client-runtime/kin/kinBills";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { KinAttachButton } from "./KinComposerAttachments";

describe("a chat opened to add bills", () => {
  it("says to attach with the paperclip, and the line goes once bills are attached", async () => {
    const asked = vi.fn();
    const add = vi.fn((_files: File[]) => Promise.resolve(true));
    await using screen = await render(
      <KinAttachButton
        addComposerAttachments={add}
        focusComposer={() => {}}
        pickOnArrival={{ ask: true, asked, line: KIN_BILLS.attachLine }}
      />,
      { router: false }, // the paperclip has no links
    );
    await expect.element(screen.getByText(KIN_BILLS.attachLine)).toBeVisible();
    expect(asked).toHaveBeenCalledTimes(1);

    const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("no file input");
    await userEvent.upload(input, new File(["%PDF"], "bill.pdf", { type: "application/pdf" }));
    await expect.element(screen.getByText(KIN_BILLS.attachLine)).not.toBeInTheDocument();
    expect(add).toHaveBeenCalledTimes(1);
  });
});
