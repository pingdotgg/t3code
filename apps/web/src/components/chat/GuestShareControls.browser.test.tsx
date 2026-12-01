import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { RegistryContext } from "@effect/atom-react";

import { openThreadHandoffDialog } from "~/state/threadHandoff";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { GuestShareDialogHost } from "./GuestShareControls";
import { ThreadHandoffDialogHost } from "./ThreadHandoffDialog";
import { openGuestShareDialog } from "./guestShareDialogState";
import { retainThreadOverlaysForThread } from "./threadOverlayRetention";

const threadA = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const threadB = { ...threadA, threadId: ThreadId.make("other-thread") };

it("closes the Share with guest dialog when the route leaves its thread", async () => {
  appAtomRegistry.reset();
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <GuestShareDialogHost />
    </RegistryContext.Provider>,
  );
  const dialog = page.getByRole("dialog", { name: "Share with guest" });

  await act(() => openGuestShareDialog(threadA));
  await expect.element(dialog).toBeVisible();
  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadA)));
  await expect.element(dialog).toBeVisible();

  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadB)));
  await expect.element(dialog).not.toBeInTheDocument();
  void screen;
  appAtomRegistry.reset();
});

it("closes the Continue on another machine dialog when the route leaves its thread", async () => {
  appAtomRegistry.reset();
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadHandoffDialogHost />
    </RegistryContext.Provider>,
  );
  const dialog = page.getByRole("dialog");

  await act(() => openThreadHandoffDialog(threadA));
  await expect.element(dialog).toBeVisible();
  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadB)));
  await expect.element(dialog).not.toBeInTheDocument();
  void screen;
  appAtomRegistry.reset();
});
