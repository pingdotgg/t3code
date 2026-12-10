import "~/index.css";

import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import {
  readRelayClientInstallCancelSignal,
  readRelayClientInstallDialogState,
  requestRelayClientInstallConfirmation,
  respondToRelayClientInstallConfirmation,
} from "../../cloud/relayClientInstallDialog";
import { RelayClientInstallDialog } from "./RelayClientInstallDialog";

async function startInstall() {
  const confirmed = requestRelayClientInstallConfirmation("2026.10.4");
  respondToRelayClientInstallConfirmation(true);
  await confirmed;
  return readRelayClientInstallCancelSignal()!;
}

describe("RelayClientInstallDialog", () => {
  it.each([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    [
      "the Cancel button",
      (screen: Screen) => screen.getByRole("button", { name: "Cancel" }).click(),
    ],
  ])("cancels a running install with %s", async (_name, dismiss) => {
    await using screen = await render(<RelayClientInstallDialog />);
    const signal = await act(startInstall);
    await expect
      .element(screen.getByRole("heading", { name: "Installing relay client" }))
      .toBeVisible();

    await dismiss(screen);

    expect(signal.aborted).toBe(true);
    await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
    expect(readRelayClientInstallDialogState()).toEqual({ status: "idle" });
  });
});
