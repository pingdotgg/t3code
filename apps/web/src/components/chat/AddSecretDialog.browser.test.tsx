import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AddSecretDialog } from "./AddSecretDialog";

it("masks the value until the reveal button is pressed", async () => {
  await using _screen = await render(
    <AddSecretDialog
      environmentId={EnvironmentId.make("env-1")}
      takenNames={[]}
      onAdd={vi.fn()}
      close={vi.fn()}
    />,
  );
  const value = page.getByRole("textbox", { name: "Value" });
  const toggle = page.getByRole("button", { name: "Show Value" });
  const masking = () => getComputedStyle(value.element()).getPropertyValue("-webkit-text-security");

  await userEvent.type(value, "demo_only");
  expect(masking()).toBe("disc");

  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  expect(masking()).toBe("none");
  await expect.element(value).toHaveFocus();

  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  expect(masking()).toBe("disc");
  await expect.element(value).toHaveValue("demo_only");
});
