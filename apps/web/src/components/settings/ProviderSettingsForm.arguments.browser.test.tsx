import { ProviderDriverKind } from "@t3tools/contracts";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { providerClients } from "./providerDriverMeta";
import { ProviderSettingsForm } from "./ProviderSettingsForm";

const definition = providerClients.get(ProviderDriverKind.make("acpRegistry"))!;
const config = (commandArgs: ReadonlyArray<string>) => ({
  source: "local",
  command: "my-agent",
  commandArgs,
});

describe("ProviderSettingsForm command arguments", () => {
  it("keeps a half-typed argument when another tab removes one above it", async () => {
    const onChange = vi.fn();
    await using screen = await render(
      <ProviderSettingsForm
        definition={definition}
        value={config(["--a", "--b", "--c"])}
        idPrefix="acp"
        variant="settings"
        onChange={onChange}
      />,
    );

    await userEvent.type(screen.getByRole("textbox", { name: "Argument 2" }), "X");
    await screen.rerender(
      <ProviderSettingsForm
        definition={definition}
        value={config(["--b", "--c"])}
        idPrefix="acp"
        variant="settings"
        onChange={onChange}
      />,
    );

    const argument = screen.getByRole("textbox", { name: "Argument 1" });
    await expect.element(argument).toHaveValue("--bX");
    await expect.element(argument).toHaveFocus();
  });
});
