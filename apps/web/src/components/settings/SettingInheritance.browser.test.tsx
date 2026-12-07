import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SettingInheritance } from "./SettingInheritance";

it("shows the cleanup model default in full", async () => {
  const environmentId = EnvironmentId.make("laptop");
  const settings = DEFAULT_SERVER_SETTINGS;
  await using screen = await render(
    <SettingInheritance
      state="default"
      summary="Built-in default"
      targets={[
        {
          environmentId,
          label: "Laptop",
          projectId: null,
          ...resolveProjectSettings(settings, null),
        },
      ]}
      environments={[
        {
          environmentId,
          label: "Laptop",
          displayUrl: "",
          serverConfig: { settings, environment: { platform: { machine: "laptop" } } } as never,
        },
      ]}
      keys={["speechPostProcessingModelSelection"]}
    />,
  );
  await userEvent.click(screen.getByRole("button"));
  const value = screen.getByText("Text generation model");
  await expect.element(value).toBeVisible();
  const element = value.element();
  expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
});
