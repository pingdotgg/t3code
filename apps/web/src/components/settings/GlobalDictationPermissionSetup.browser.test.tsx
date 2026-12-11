import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render, stubGlobal } from "../../../test/render";
import { setGlobalDictationPermissions } from "../../speech/globalDictationPermissions";
import { GlobalDictationPermissionSetup } from "./GlobalDictationPermissionSetup";

it("offers the missing permissions and clears setup once both are available", async () => {
  const openPane = vi.fn(async () => {});
  using _bridge = stubGlobal("desktopBridge", { openGlobalDictationPermission: openPane });
  using cleanup = new DisposableStack();
  cleanup.defer(() => setGlobalDictationPermissions(null));
  setGlobalDictationPermissions({ accessibility: false, inputMonitoring: false });
  await using screen = await render(<GlobalDictationPermissionSetup />);
  const accessibility = screen.getByRole("button", { name: "Open Accessibility settings" });
  const monitoring = screen.getByRole("button", { name: "Open Input Monitoring settings" });
  await userEvent.click(accessibility);
  await userEvent.click(monitoring);
  expect(openPane.mock.calls).toEqual([["accessibility"], ["inputMonitoring"]]);
  await act(() => setGlobalDictationPermissions({ accessibility: true, inputMonitoring: false }));
  await expect.element(accessibility).not.toBeInTheDocument();
  await expect.element(monitoring).toBeVisible();
  await act(() => setGlobalDictationPermissions({ accessibility: true, inputMonitoring: true }));
  await expect.element(screen.getByText("Allow access to finish setup")).not.toBeInTheDocument();
});
