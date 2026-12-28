import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AuthTerminalReadScope } from "@t3tools/contracts/auth";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { render } from "../../test/render";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { resetConfirmDialogForTests } from "../confirmDialog";
import { appAtomRegistry } from "../rpc/atomRegistry";

import { confirmThreadArchive } from "./terminalCloseConfirm";

const THREAD: ScopedThreadRef = scopeThreadRef(
  EnvironmentId.make("environment"),
  ThreadId.make("thread"),
);

function ArchiveButton() {
  const [result, setResult] = useState("pending");
  return (
    <>
      <button
        type="button"
        onClick={() => {
          void confirmThreadArchive(THREAD, "Build").then((confirmed) =>
            setResult(confirmed ? "confirmed" : "cancelled"),
          );
        }}
      >
        Archive
      </button>
      <output data-testid="result">{result}</output>
    </>
  );
}

it("asks before archiving when the thread has a running terminal process", async () => {
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    confirmThreadArchive: false,
    confirmTerminalClose: true,
  });
  resetConfirmDialogForTests();
  await using screen = await render(
    <>
      <ArchiveButton />
      <ConfirmDialogHost />
    </>,
  );
  const sessions = [
    {
      target: { terminalId: "terminal-1" },
      state: {
        hasRunningSubprocess: true,
        summary: { label: "npm run dev", hasRunningSubprocess: true },
      },
    },
  ];
  let reads = 0;
  using _get = vi.spyOn(appAtomRegistry, "get").mockImplementation(() => {
    reads += 1;
    return (
      reads === 1
        ? AsyncResult.success({
            authenticated: true,
            auth: {},
            permissions: [AuthTerminalReadScope],
          })
        : sessions
    ) as never;
  });

  await userEvent.click(screen.getByRole("button", { name: "Archive" }));
  await expect.element(page.getByText('Archive thread "Build"?')).toBeVisible();
  const dialogText = page.getByRole("alertdialog").element().textContent ?? "";
  expect(dialogText).toContain("This stops running terminal processes and clears their histories");
  expect(dialogText).toContain('"npm run dev"');
  await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toHaveFocus();
  await userEvent.keyboard("{Tab}{Enter}");
  await expect.element(screen.getByTestId("result")).toHaveTextContent("confirmed");
});

it("does not ask when the archive setting is off and no terminal process is running", async () => {
  using stack = new DisposableStack();
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    confirmThreadArchive: false,
    confirmTerminalClose: true,
  });
  resetConfirmDialogForTests();
  await using screen = await render(
    <>
      <ArchiveButton />
      <ConfirmDialogHost />
    </>,
  );
  let reads = 0;
  using _get = vi.spyOn(appAtomRegistry, "get").mockImplementation(() => {
    reads += 1;
    return (
      reads === 1
        ? AsyncResult.success({
            authenticated: true,
            auth: {},
            permissions: [AuthTerminalReadScope],
          })
        : []
    ) as never;
  });

  await userEvent.click(screen.getByRole("button", { name: "Archive" }));
  await expect.element(screen.getByTestId("result")).toHaveTextContent("confirmed");
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
});
