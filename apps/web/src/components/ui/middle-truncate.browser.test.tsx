import "~/index.css";

import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { MiddleTruncate } from "./middle-truncate";

it("copies a selected name as one line", async () => {
  const branch = "fix/profile-review-email-conflict-check";
  await using screen = await render(
    <div style={{ width: 160 }}>
      <code className="flex min-w-0">
        <MiddleTruncate value={branch} showTitle={false} />
      </code>
    </div>,
  );
  const truncate = screen.container.querySelector("code > span")!;
  const selection = window.getSelection()!;
  selection.selectAllChildren(truncate);

  const clipboard = new DataTransfer();
  const event = new ClipboardEvent("copy", {
    bubbles: true,
    cancelable: true,
    clipboardData: clipboard,
  });
  truncate.dispatchEvent(event);
  const copied = event.defaultPrevented ? clipboard.getData("text/plain") : selection.toString();

  expect(copied).toBe(branch);
});
