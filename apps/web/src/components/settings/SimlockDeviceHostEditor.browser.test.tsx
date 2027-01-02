import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { newSimlockDeviceHost } from "./simlockDeviceHostsSettings.logic";
import { SimlockDeviceHostEditor } from "./SimlockDeviceHostEditor";

it.each(["3", "۳", "٣"])("reads %s typed in Devices at once as 3", async (typed) => {
  await using _screen = await render(
    <SimlockDeviceHostEditor
      host={newSimlockDeviceHost("simlock-test")}
      isNew
      environments={[]}
      busy={false}
      onSave={() => {}}
      onClose={() => {}}
    />,
  );
  const input = page.getByRole("spinbutton", { name: "Devices at once" });
  await userEvent.clear(input);
  await userEvent.type(input, typed);
  await expect.element(input).toHaveValue(3);
});
