import { userEvent } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { CustomUrlSchemeRulesSetting } from "./CustomUrlSchemeRulesSetting";
import { SettingsScopeProvider } from "./SettingsScopeContext";

it("adds, rejects and removes link rules", async () => {
  await using screen = await render(
    <SettingsScopeProvider deviceOnly search={{}} onChange={() => undefined}>
      <CustomUrlSchemeRulesSetting />
    </SettingsScopeProvider>,
  );
  const input = screen.getByLabelText("New custom link rule");
  const add = screen.getByRole("button", { name: "Add" });

  await expect.element(add).toBeDisabled();
  await userEvent.fill(input, "javascript://x/y");
  await expect.element(screen.getByText("This scheme can never be allowed.")).toBeVisible();
  await expect.element(add).toBeDisabled();

  await userEvent.fill(input, "portfolio://ws/*");
  await userEvent.click(add);
  await expect.element(screen.getByText("portfolio://ws/*")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Remove rule portfolio://ws/*" }));
  await expect.element(screen.getByText("portfolio://ws/*")).not.toBeInTheDocument();
});
