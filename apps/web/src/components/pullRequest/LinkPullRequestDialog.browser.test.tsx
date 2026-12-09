import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const linking = vi.hoisted(() => ({
  changeLink: vi.fn<(...args: unknown[]) => Promise<void>>(),
  archivedAt: null as string | null,
}));

vi.mock(import("~/hooks/usePullRequestLinking"), async (original) => ({
  ...(await original()),
  usePullRequestLinking: (() => ({
    mode: "multiple",
    canLink: () => true,
    changeLink: linking.changeLink,
  })) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useThreadShell: () =>
    linking.archivedAt === null ? null : ({ archivedAt: linking.archivedAt } as never),
  readThreadShell: () =>
    linking.archivedAt === null ? null : ({ archivedAt: linking.archivedAt } as never),
  readThreadDetailSnapshot: () => null,
  useQuietThreadProjection: () => null,
}));

import { RegistryContext } from "@effect/atom-react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { LinkPullRequestDialogHost, openLinkPullRequestDialog } from "./LinkPullRequestDialog";

const PR_URL = "https://github.com/acme/demo-app/pull/7";

const enterEvent = (init?: KeyboardEventInit) =>
  new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });

async function openDialog() {
  linking.changeLink.mockReset().mockResolvedValue(undefined);
  linking.archivedAt = null;
  appAtomRegistry.reset();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => appAtomRegistry.reset());
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <LinkPullRequestDialogHost />
      </RegistryContext.Provider>,
    ),
  );
  await act(() =>
    openLinkPullRequestDialog({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
    }),
  );
  const owned = stack.move();
  return {
    ...screen,
    input: page.getByPlaceholder("Pull request URL or #42"),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("starts only one link request on repeated Enter presses while pending and retries after failure", async () => {
  await using dialog = await openDialog();
  const pending = Promise.withResolvers<void>();
  linking.changeLink.mockReturnValueOnce(pending.promise);
  await dialog.input.fill(PR_URL);

  await act(() => {
    const element = dialog.input.element();
    element.dispatchEvent(enterEvent());
    element.dispatchEvent(enterEvent());
  });
  await userEvent.keyboard("{Enter}");

  expect(linking.changeLink).toHaveBeenCalledOnce();
  await expect.element(dialog.input).toHaveAttribute("readonly");

  await act(() => pending.reject(new Error("link failed")));
  await expect.element(page.getByText("link failed")).toBeVisible();
  await expect.element(dialog.input).not.toHaveAttribute("readonly");

  await userEvent.keyboard("{Enter}");
  expect(linking.changeLink).toHaveBeenCalledTimes(2);
  await expect.element(dialog.input).not.toBeInTheDocument();
});

it("blocks opening and submitting when the target thread is archived", async () => {
  await using dialog = await openDialog();
  const dialogPopup = page.getByRole("dialog", { name: "Link pull request" });
  const threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };

  await dialog.input.fill(PR_URL);
  linking.archivedAt = "2026-01-02T00:00:00.000Z";
  await userEvent.keyboard("{Enter}");

  expect(linking.changeLink).not.toHaveBeenCalled();
  await expect.element(dialogPopup).not.toBeInTheDocument();

  await act(() => openLinkPullRequestDialog(threadRef));
  await expect.element(dialogPopup).not.toBeInTheDocument();

  linking.archivedAt = null;
  await act(() => openLinkPullRequestDialog(threadRef));
  await expect.element(dialogPopup).toBeVisible();

  linking.archivedAt = "2026-01-02T00:00:00.000Z";
  await dialog.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <LinkPullRequestDialogHost />
    </RegistryContext.Provider>,
  );
  await expect.element(dialogPopup).not.toBeInTheDocument();

  linking.archivedAt = null;
  await dialog.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <LinkPullRequestDialogHost />
    </RegistryContext.Provider>,
  );
  await expect.element(dialogPopup).not.toBeInTheDocument();
});
