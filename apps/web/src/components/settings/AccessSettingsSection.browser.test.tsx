import { RegistryContext } from "@effect/atom-react";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { AccessSettingsSection } from "./AccessSettingsSection";

it("shows no Settings section when no environment is connected", async () => {
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <AccessSettingsSection />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByRole("heading", { name: "Settings" })).not.toBeInTheDocument();
});
