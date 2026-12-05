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

import { render, stubGlobal } from "../../../test/render";
import { renderInSplitPane } from "../../../test/splitPane";
import { showLayoutTabMenu } from "../../layout/PaneTabs";
import { LayoutPaneContext, useLayoutPane } from "../../layout/layoutPaneContext";
import { findLayoutTab } from "../../layout/layoutModel";
import { useLayoutStore } from "../../layout/layoutStore";
import { ensureLocalApi } from "../../localApi";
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
        parentThreadLink={null}
        onOpenThread={() => {}}
        rightPanelOpen={false}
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
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await screen.getByText("Outside rename").click();

    await expect.element(input).not.toBeInTheDocument();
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
    expect(persisted.title).toBe("My edited title");
  },
);

it("preserves a concurrent title update when an untouched tab menu rename ends", async () => {
  persisted.title = "New thread";
  const content = { kind: "launcher", id: "rename-target", context: null } as const;
  useLayoutStore.getState().openTab(content, { placement: "active-pane", position: "end" });
  const tabId = findLayoutTab(useLayoutStore.getState().layout, (tab) => tab.content === content)!
    .tab.id;
  function TabHeader({ title }: { title: string }) {
    return (
      <LayoutPaneContext value={{ ...useLayoutPane(), tabId }}>{header(title)}</LayoutPaneContext>
    );
  }
  await using screen = await render(<TabHeader title={persisted.title} />);
  using _menu = vi.spyOn(ensureLocalApi().contextMenu, "show").mockResolvedValue("rename");
  await showLayoutTabMenu(tabId, { x: 0, y: 0 }, []);
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await expect.element(input).toHaveValue("New thread");

  persisted.title = "Fix login redirect";
  await screen.rerender(<TabHeader title={persisted.title} />);
  await userEvent.keyboard("{Enter}");

  await expect.element(input).not.toBeInTheDocument();
  expect(persisted.title).toBe("Fix login redirect");
});

it("opens the thread menu on a desktop title click without waiting", async () => {
  openMenu.mockClear();
  using _bridge = stubGlobal("desktopBridge", {});
  await using screen = await render(header("New thread"));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
});

it("keeps the Escape that cancels a rename from also reaching window shortcuts", async () => {
  persisted.title = "New thread";
  await using screen = await render(header(persisted.title));
  const titleButton = screen.getByRole("button", { name: "Thread actions for New thread" });
  await titleButton.dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await input.fill("Unsaved title");

  // The thread find bar closes from a window keydown listener that skips handled events.
  const windowEscapes: boolean[] = [];
  const recordEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") windowEscapes.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", recordEscape);
  using _listener = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", recordEscape),
  };
  await userEvent.keyboard("{Escape}");

  await expect.element(input).not.toBeInTheDocument();
  await expect.element(titleButton).toHaveFocus();
  expect(persisted.title).toBe("New thread");
  expect(windowEscapes).not.toContain(false);
});

it.each([
  { case: "a lone narrow pane", paneWidths: [420] },
  { case: "two split panes", paneWidths: [420, 420] },
])("keeps a long thread title inside $case", async ({ paneWidths }) => {
  const title = "Investigate why the workspace pane header clips its trailing actions";
  await using screen = await renderInSplitPane(
    paneWidths.map(() => header(title)),
    { paneWidths },
  );
  for (const [index] of paneWidths.entries()) {
    await expect
      .element(screen.pane(index).getByRole("button", { name: `Thread actions for ${title}` }))
      .toBeVisible();
    expect(screen.overflowingElements(index)).toEqual([]);
  }
});
