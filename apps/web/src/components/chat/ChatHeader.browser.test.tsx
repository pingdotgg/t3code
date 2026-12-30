import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  useThreadActionMenu: ({ threadRef }) => ({
    openMenu: () => openMenu(threadRef?.threadId),
    closeMenu: () => {},
    readMenu: () => null,
  }),
}));

import "../../index.css";
import { render } from "../../../test/render";
import { ChatHeader } from "./ChatHeader";

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        originTitle={null}
        originDescription={null}
        onOpenOrigin={() => {}}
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

it("does not open the current thread's menu when the parent is right-clicked", async () => {
  openMenu.mockClear();
  await using screen = await render(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="Child thread"
      isServerThread
      activeProject={null}
      originTitle="Parent thread"
      originDescription="Open parent thread: Parent thread"
      onOpenOrigin={() => {}}
      originThreadEnvironmentId={EnvironmentId.make("environment")}
      originThreadId={ThreadId.make("parent")}
      rightPanelOpen={false}
    />,
  );
  await screen
    .getByRole("button", { name: "Open parent thread: Parent thread" })
    .click({ button: "right" });
  expect(openMenu).not.toHaveBeenCalledWith("thread");
  expect(openMenu).toHaveBeenLastCalledWith("parent");

  await screen
    .getByRole("button", { name: "Thread actions for Child thread" })
    .click({ button: "right" });
  expect(openMenu).toHaveBeenLastCalledWith("thread");
});

it("keeps the title menu reachable beside a linked environment's badge", async () => {
  await using screen = await render(
    <div data-header-width className="flex">
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle="Fix payment validation errors"
        activeThreadLinkOrigin="Office MacBook Pro"
        isServerThread
        activeProject={null}
        originTitle={null}
        originDescription={null}
        onOpenOrigin={() => {}}
        rightPanelOpen={false}
      />
    </div>,
  );
  const container = document.querySelector<HTMLElement>("[data-header-width]")!;
  const item = document.querySelector('li[aria-current="page"]')!;
  const title = screen
    .getByRole("button", { name: "Thread actions for Fix payment validation errors" })
    .element();
  const label = screen.getByText("From Office MacBook Pro").element();
  const name = item.querySelector('[aria-hidden][dir="auto"]')!;
  const clip = name.parentElement!;
  const badge = clip.parentElement!;
  const width = (element: Element) => element.getBoundingClientRect().width;
  const labelShown = () => label.getBoundingClientRect().top < clip.getBoundingClientRect().bottom;

  // Room for the whole badge and a 42px title: the layout before the badge could shrink.
  const fullBadge = width(badge);
  const reserved = width(container) - width(item);
  container.style.width = `${reserved + fullBadge + 42}px`;
  expect(width(title)).toBeCloseTo(42, 0);
  expect(width(badge)).toBeCloseTo(fullBadge, 0);
  expect(labelShown()).toBe(true);
  expect(width(name)).toBe(0);

  container.style.width = `${reserved + 94}px`;
  expect(width(title)).toBeCloseTo(40, 0);
  expect(badge.getBoundingClientRect().right).toBeLessThanOrEqual(
    item.getBoundingClientRect().right,
  );
  expect(labelShown()).toBe(false);
  expect(width(name)).toBeGreaterThan(30);
});
