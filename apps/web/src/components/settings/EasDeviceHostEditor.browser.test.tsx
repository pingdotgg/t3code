import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { newEasDeviceHost } from "./easDeviceHostsSettings.logic";
import { EasDeviceHostEditor } from "./EasDeviceHostEditor";

it.each(["12", "۱۲", "١٢"])("reads %s typed in Session minutes as 12", async (typed) => {
  await using _screen = await render(
    <EasDeviceHostEditor
      environmentId={EnvironmentId.make("eas-test")}
      host={newEasDeviceHost("eas-test")}
      isNew
      removed={false}
      busy={false}
      onSave={() => {}}
      onClose={() => {}}
    />,
  );
  const input = page.getByRole("spinbutton", { name: "Session minutes" });
  await userEvent.clear(input);
  await userEvent.type(input, typed);
  await expect.element(input).toHaveValue(12);
});
