import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";

it("links the reference field to its validation message for screen readers", async () => {
  await using _screen = await render(
    <PullRequestThreadDialog
      open
      environmentId={EnvironmentId.make("environment-1")}
      threadId={ThreadId.make("thread-1")}
      cwd={null}
      initialReference={null}
      onOpenChange={() => {}}
      onPrepared={() => {}}
    />,
  );
  const input = page.getByRole("textbox", { name: /pull request/i });
  await expect.element(input).not.toHaveAttribute("aria-invalid", "true");

  await userEvent.type(input, "not a pull request");
  const message = "Use a pull request URL, checkout command, 123, or #123.";
  await expect.element(page.getByText(message)).toBeVisible();
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  await expect.element(input).toHaveAccessibleDescription(message);
});
