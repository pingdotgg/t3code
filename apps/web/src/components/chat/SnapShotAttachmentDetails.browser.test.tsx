import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SnapShotCopyButton } from "./SnapShotAttachmentDetails";

it("names the snapshot copy button Copied while the checkmark shows", async () => {
  await using screen = await render(<SnapShotCopyButton onCopy={() => Promise.resolve()} />, {
    router: false,
  });

  await userEvent.click(screen.getByRole("button", { name: "Copy snapshot" }));
  await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
});
