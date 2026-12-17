import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T3_CODE_DARK_THEME_COLORS } from "@t3tools/shared/themePalettes";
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

import "~/index.css";
import { render } from "../../../test/render";
import { applyThemeColorPreview } from "../../themePalette";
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

it.each([
  ["a distinct toolbar", true],
  ["a toolbar that is the canvas", false],
] as const)("colors the breadcrumb for %s", async (_name, distinct) => {
  const root = document.documentElement;
  using _theme = {
    [Symbol.dispose]: () => {
      root.removeAttribute("style");
      delete root.dataset.themeId;
      delete root.dataset.themeDistinctToolbar;
    },
  };
  applyThemeColorPreview(
    {
      ...T3_CODE_DARK_THEME_COLORS,
      text: "#00ff41",
      mutedForeground: "#008f11",
      iconMuted: "#008f11",
      ...(distinct
        ? { toolbar: "#008f11", toolbarForeground: "#000000" }
        : { toolbarForeground: "#00ff41" }),
    },
    "dark",
    undefined,
  );
  await using screen = await render(
    <>
      <header data-chat-header>
        <ChatHeader
          activeThreadEnvironmentId={EnvironmentId.make("environment")}
          activeThreadId={ThreadId.make("thread")}
          activeThreadTitle="Child"
          isServerThread
          activeProject={null}
          parentThreadLink={{ threadId: ThreadId.make("parent"), title: "Parent" }}
          onOpenThread={() => {}}
          rightPanelOpen={false}
        />
      </header>
      <span className="text-muted-foreground">Canvas muted</span>
      <span className="text-foreground">Canvas text</span>
    </>,
  );
  const colorOf = (element: Element | null | undefined) =>
    element ? getComputedStyle(element).color : undefined;
  const container = screen.container;
  const parent = screen.getByRole("button", { name: "Open parent thread: Parent" }).element();
  const separator = container.querySelector("nav li[aria-hidden]");
  const title = container.querySelector("nav li[aria-current]");
  const toolbarText = colorOf(container.querySelector("[data-chat-header]"));
  const canvasMuted = colorOf(screen.getByText("Canvas muted").element());

  if (distinct) {
    expect([colorOf(parent), colorOf(separator), colorOf(title)]).toEqual([
      toolbarText,
      toolbarText,
      toolbarText,
    ]);
    expect(toolbarText).not.toBe(canvasMuted);
  } else {
    expect(colorOf(title)).toBe(colorOf(screen.getByText("Canvas text").element()));
    expect([colorOf(parent), colorOf(separator)]).toEqual([canvasMuted, canvasMuted]);
  }
});
