import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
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

import { retainThreadOverlaysForThread } from "~/components/chat/threadOverlayRetention";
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

it("focuses the reference input when the dialog opens", async () => {
  await using dialog = await openDialog();
  await expect.element(dialog.input).toHaveFocus();
});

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

it.each([{ isComposing: true }, { keyCode: 229 }, { repeat: true }])(
  "ignores Enter during IME composition or auto-repeat without validating or submitting: %j",
  async (ignoredEnter) => {
    await using dialog = await openDialog();

    await act(() => dialog.input.element().dispatchEvent(enterEvent(ignoredEnter)));
    await expect
      .element(page.getByText("Paste a pull request URL or enter 123 / #123."))
      .not.toBeInTheDocument();
    expect(linking.changeLink).not.toHaveBeenCalled();

    await dialog.input.fill(PR_URL);
    await act(() => dialog.input.element().dispatchEvent(enterEvent(ignoredEnter)));
    expect(linking.changeLink).not.toHaveBeenCalled();

    await userEvent.keyboard("{Enter}");
    expect(linking.changeLink).toHaveBeenCalledOnce();
    await expect.element(dialog.input).not.toBeInTheDocument();
  },
);

it("shows the number error in the UI language when the thread has no repository", async () => {
  linking.changeLink.mockReset().mockResolvedValue(undefined);
  appAtomRegistry.reset();
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <LinkPullRequestDialogHost />
    </RegistryContext.Provider>,
    { locale: "de" },
  );
  await act(() =>
    openLinkPullRequestDialog({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
    }),
  );

  await page.getByRole("textbox").fill("123");
  await userEvent.keyboard("{Enter}");

  await expect
    .element(
      page.getByText(
        "Füge die vollständige Pull-Request-URL ein. Dieser Thread hat kein Repository, in dem die Nummer aufgelöst werden kann.",
      ),
    )
    .toBeVisible();
  expect(page.getByText(/this thread has no repository/).query()).toBeNull();
  appAtomRegistry.reset();
});

it("closes when leaving its thread, drops unsaved input, and ignores a left thread's settling submit", async () => {
  await using dialog = await openDialog();
  const dialogPopup = page.getByRole("dialog", { name: "Link pull request" });
  const threadA = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const threadB = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("other-thread"),
  };

  await expect.element(dialogPopup).toBeVisible();
  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadA)));
  await expect.element(dialogPopup).toBeVisible();

  await dialog.input.fill(PR_URL);
  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadB)));
  await expect.element(dialogPopup).not.toBeInTheDocument();

  await act(() => openLinkPullRequestDialog(threadA));
  await expect.element(dialog.input).toHaveValue("");
  await act(() => retainThreadOverlaysForThread(null));
  await expect.element(dialogPopup).not.toBeInTheDocument();

  const pending = Promise.withResolvers<void>();
  linking.changeLink.mockReturnValueOnce(pending.promise);
  await act(() => openLinkPullRequestDialog(threadA));
  await dialog.input.fill(PR_URL);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(linking.changeLink).toHaveBeenCalledOnce());

  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadB)));
  await expect.element(dialogPopup).not.toBeInTheDocument();

  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadA)));
  await act(() => openLinkPullRequestDialog(threadA));
  await expect.element(dialogPopup).toBeVisible();

  await act(async () => {
    pending.resolve(undefined);
    await settlePromise(() => Promise.resolve());
  });
  await expect.element(dialogPopup).toBeVisible();

  const sameThreadPending = Promise.withResolvers<void>();
  linking.changeLink.mockReturnValueOnce(sameThreadPending.promise);
  await dialog.input.fill(PR_URL);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(linking.changeLink).toHaveBeenCalledTimes(2));

  await act(() => openLinkPullRequestDialog(threadA));
  await expect.element(dialogPopup).toBeVisible();

  await act(async () => {
    sameThreadPending.resolve(undefined);
    await settlePromise(() => Promise.resolve());
  });
  await expect.element(dialogPopup).not.toBeInTheDocument();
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
