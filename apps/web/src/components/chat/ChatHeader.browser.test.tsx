import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu, closeMenu: () => {}, readMenu: () => null }),
}));

import type { ComponentProps } from "react";
import { render } from "../../../test/render";
import { ChatHeader } from "./ChatHeader";

const delegatingThreadRef = {
  environmentId: EnvironmentId.make("delegating-environment"),
  threadId: ThreadId.make("delegating-thread"),
};

function header(
  title: string,
  parent: Pick<ComponentProps<typeof ChatHeader>, "parentThreadLink" | "onOpenThread"> = {
    parentThreadLink: null,
    onOpenThread: () => {},
  },
) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        {...parent}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);

it("opens a delegated thread's parent on the environment that delegated it", async () => {
  const onOpenThread = vi.fn();
  await using screen = await render(
    header("Wave 2 Coordinator", {
      parentThreadLink: {
        threadRef: delegatingThreadRef,
        title: "Meridian scaling",
        openable: true,
      },
      onOpenThread,
    }),
  );

  await screen.getByRole("button", { name: "Open parent thread: Meridian scaling" }).click();

  expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(
    delegatingThreadRef.threadId,
    delegatingThreadRef.environmentId,
  );
});

it("names a parent on an unreachable environment without offering to open it", async () => {
  await using screen = await render(
    header("Wave 2 Coordinator", {
      parentThreadLink: {
        threadRef: delegatingThreadRef,
        title: "Meridian scaling",
        openable: false,
      },
      onOpenThread: () => {},
    }),
  );

  await expect
    .element(
      screen.getByRole("navigation", { name: "Thread breadcrumb" }).getByText("Meridian scaling"),
    )
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open parent thread: Meridian scaling" }))
    .not.toBeInTheDocument();
});
