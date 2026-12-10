import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { EasDeviceHostEditor } from "./EasDeviceHostEditor";
import { newEasDeviceHost } from "./easDeviceHostsSettings.logic";

describe("EasDeviceHostEditor", () => {
  it("does not save an Expo host that was removed elsewhere", async () => {
    const host = newEasDeviceHost("expo-1");
    const onSave = vi.fn();
    await using _screen = await render(
      <EasDeviceHostEditor
        environmentId={EnvironmentId.make("environment-1")}
        host={host}
        isNew={false}
        removed
        busy={false}
        onSave={onSave}
        onClose={() => {}}
      />,
      { router: false },
    );

    await expect.element(page.getByRole("heading", { name: "Edit Expo host" })).toBeVisible();
    await expect.element(page.getByText("This device host no longer exists.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Save host" })).toBeDisabled();
  });
});
