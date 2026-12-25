import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId, type SpacePageSummary } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { spaceAskAgentAtom } from "./agent/askAgentState";
import { spaceAgentReviewAtom } from "./review/reviewState";
import { spacePageHistoryAtom } from "./history/historyState";

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  duplicate: vi.fn(),
  template: vi.fn(),
  features: {} as Record<string, true>,
  dirty: false,
  copied: vi.fn(),
  downloaded: vi.fn(),
  markdown: { title: "Road/map", markdown: "# Road" },
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      duplicatePage: { permissionAtom: () => Atom.make(true) },
      setPageTemplate: { permissionAtom: () => Atom.make(true) },
      askAgent: { permissionAtom: () => Atom.make(true) },
    } as never,
  };
});

vi.mock(import("~/hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  writeTextToClipboard: ((text: string) => {
    mocks.calls.push("copy");
    mocks.copied(text);
    return Promise.resolve(true);
  }) as never,
}));

vi.mock(import("~/proposedPlan"), async (original) => ({
  ...(await original()),
  downloadPlanAsTextFile: ((name: string, contents: string) => {
    mocks.downloaded(name, contents);
  }) as never,
}));

vi.mock(import("@t2code/client-runtime/spaces-markdown"), async (original) => ({
  ...(await original()),
  readSpacePageMarkdown: (() => {
    mocks.calls.push("read");
    return Promise.resolve(mocks.markdown);
  }) as never,
}));

vi.mock(import("./pageActions"), async (original) => ({
  ...(await original()),
  useSpacesFeatures: (() => mocks.features) as never,
  duplicateSpacePage: ((input: { includeSubpages: boolean }) => {
    mocks.calls.push(`duplicate:${input.includeSubpages}`);
    mocks.duplicate(input);
    return Promise.resolve(true);
  }) as never,
  setSpacePageTemplate: ((input: { template: boolean }) => {
    mocks.template(input);
    return Promise.resolve(true);
  }) as never,
}));

vi.mock(import("./sessionRuntime"), () => ({
  spaceDocuments: (() => ({
    open: () => ({
      ready: Promise.resolve({
        session: { getSnapshot: () => ({ dirty: mocks.dirty }) },
        save: () => {
          mocks.calls.push("save");
          return Promise.resolve();
        },
      }),
      release: () => {},
    }),
  })) as never,
}));

import { SpacePageMenu } from "./SpacePageMenu";
import { PAGE_WIDTH_STORAGE_KEY } from "./pageWidth";

const environmentId = EnvironmentId.make("env");
const target = {
  environmentId,
  spaceId: SpaceId.make("space"),
  pageId: SpacePageId.make("page"),
};
const summary: SpacePageSummary = {
  id: target.pageId,
  spaceId: target.spaceId,
  title: "Page",
  revision: 1,
  rootOrder: "1",
  createdAt: "2026-10-26T00:00:00.000Z",
  updatedAt: "2026-10-26T00:00:00.000Z",
};

function menu(
  options: {
    page?: SpacePageSummary;
    isRow?: boolean;
    history?: { undo: boolean; redo: boolean };
    run?: (direction: "undo" | "redo") => void;
  } = {},
) {
  const history = options.history ?? { undo: false, redo: false };
  return (
    <SpacePageMenu
      target={target}
      page={options.page ?? summary}
      isRow={options.isRow ?? false}
      isV2
      fullPage
      peek={false}
      history={{ current: { availability: () => history, run: options.run ?? (() => {}) } }}
      structure={{ current: null }}
      recovery={{ current: null }}
      liveSpaceId={() => target.spaceId}
      onOpenPage={() => {}}
    />
  );
}

function reset() {
  mocks.calls.length = 0;
  mocks.duplicate.mockReset();
  mocks.template.mockReset();
  mocks.copied.mockReset();
  mocks.downloaded.mockReset();
  appAtomRegistry.set(spaceAskAgentAtom, null);
  appAtomRegistry.set(spacePageHistoryAtom, null);
  mocks.features = { pageDuplicate: true };
  mocks.dirty = false;
  localStorage.removeItem(PAGE_WIDTH_STORAGE_KEY);
}

const openMenu = () => userEvent.click(browserPage.getByRole("button", { name: "More actions" }));
const labels = () =>
  [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')].map(
    (element) => element.textContent?.trim() ?? "",
  );

describe("SpacePageMenu", () => {
  it("lists every page action in one menu", async () => {
    reset();
    await using _screen = await render(menu());
    await openMenu();
    await expect.element(browserPage.getByRole("menuitem", { name: "View trash" })).toBeVisible();
    expect(labels()).toEqual([
      "Duplicate",
      "Duplicate without sub-pages",
      "Move to…",
      "Add sub-page",
      "Copy link",
      "Share…",
      "Copy as Markdown",
      "Export as Markdown",
      "Mark as template",
      "Full width",
      "Undo saved change",
      "Redo saved change",
      "Move to trash",
      "View trash",
    ]);
  });

  it("leaves out duplicate and templates on a server without them, and for a row page", async () => {
    reset();
    mocks.features = {};
    await using screen = await render(menu());
    await openMenu();
    await expect.element(browserPage.getByRole("menuitem", { name: "View trash" })).toBeVisible();
    expect(labels()).not.toContain("Duplicate");
    expect(labels()).not.toContain("Mark as template");
    await userEvent.keyboard("{Escape}");

    mocks.features = { pageDuplicate: true };
    await screen.rerender(menu({ isRow: true }));
    await openMenu();
    await expect.element(browserPage.getByRole("menuitem", { name: "View trash" })).toBeVisible();
    expect(labels()).toEqual([
      "Copy link",
      "Share…",
      "Copy as Markdown",
      "Export as Markdown",
      "Full width",
      "Undo saved change",
      "Redo saved change",
      "Move to trash",
      "View trash",
    ]);
  });

  it("enables Undo and Redo from the saved history when the menu opens", async () => {
    reset();
    const run = vi.fn();
    await using _screen = await render(menu({ history: { undo: true, redo: false }, run }));
    await openMenu();
    const undo = browserPage.getByRole("menuitem", { name: "Undo saved change" });
    await expect.element(undo).not.toHaveAttribute("aria-disabled", "true");
    await expect
      .element(browserPage.getByRole("menuitem", { name: "Redo saved change" }))
      .toHaveAttribute("aria-disabled", "true");
    await undo.click();
    expect(run).toHaveBeenCalledWith("undo");
  });

  it("keeps Full width for this viewer across a remount", async () => {
    reset();
    await using first = await render(menu());
    await openMenu();
    await browserPage.getByRole("menuitemcheckbox", { name: "Full width" }).click();
    expect(JSON.parse(localStorage.getItem(PAGE_WIDTH_STORAGE_KEY) ?? "null")).toEqual(["page"]);
    await first.unmount();

    await using _second = await render(menu());
    await openMenu();
    await expect
      .element(browserPage.getByRole("menuitemcheckbox", { name: "Full width" }))
      .toBeChecked();
    reset();
  });

  it("duplicates with or without sub-pages, saving pending edits first", async () => {
    reset();
    mocks.dirty = true;
    await using _screen = await render(menu());
    await openMenu();
    await browserPage.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
    await vi.waitFor(() => expect(mocks.duplicate).toHaveBeenCalledTimes(1));
    expect(mocks.calls).toEqual(["save", "duplicate:true"]);

    await openMenu();
    await browserPage.getByRole("menuitem", { name: "Duplicate without sub-pages" }).click();
    await vi.waitFor(() => expect(mocks.duplicate).toHaveBeenCalledTimes(2));
    expect(mocks.duplicate.mock.calls[1]?.[0]).toMatchObject({
      includeSubpages: false,
      page: { id: "page" },
    });
  });

  it("flips the template entry with the page's template state", async () => {
    reset();
    await using screen = await render(menu({ page: { ...summary, isTemplate: true } }));
    await openMenu();
    await browserPage.getByRole("menuitem", { name: "Remove from templates" }).click();
    await vi.waitFor(() =>
      expect(mocks.template).toHaveBeenCalledWith(expect.objectContaining({ template: false })),
    );
    await screen.rerender(menu());
    await openMenu();
    await expect
      .element(browserPage.getByRole("menuitem", { name: "Mark as template" }))
      .toBeVisible();
  });

  it("copies and exports the page as Markdown, saving pending edits first", async () => {
    reset();
    mocks.dirty = true;
    await using _screen = await render(menu());
    await openMenu();
    await browserPage.getByRole("menuitem", { name: "Copy as Markdown" }).click();
    await vi.waitFor(() => expect(mocks.copied).toHaveBeenCalledWith("# Road"));
    expect(mocks.calls).toEqual(["save", "read", "copy"]);

    await openMenu();
    await browserPage.getByRole("menuitem", { name: "Export as Markdown" }).click();
    await vi.waitFor(() => expect(mocks.downloaded).toHaveBeenCalledTimes(1));
    expect(mocks.downloaded).toHaveBeenCalledWith("Road map.md", "# Road\n");
  });

  it("offers Ask agent only where the server can ask, and opens the dialog for the page", async () => {
    reset();
    await using screen = await render(menu());
    await openMenu();
    await expect.element(browserPage.getByRole("menuitem", { name: "View trash" })).toBeVisible();
    expect(labels()).not.toContain("Ask agent…");
    await userEvent.keyboard("{Escape}");

    mocks.features = { pageDuplicate: true, agentAsk: true };
    await screen.rerender(menu());
    await openMenu();
    await browserPage.getByRole("menuitem", { name: "Ask agent…" }).click();
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(spaceAskAgentAtom)).toEqual({
        environmentId,
        pageId: target.pageId,
      }),
    );
  });

  it("offers Version history only where the server keeps it, for row pages too, and opens it for the page", async () => {
    reset();
    await using screen = await render(menu());
    await openMenu();
    await expect.element(browserPage.getByRole("menuitem", { name: "View trash" })).toBeVisible();
    expect(labels()).not.toContain("Version history…");
    await userEvent.keyboard("{Escape}");

    mocks.features = { pageDuplicate: true, pageHistory: true };
    await screen.rerender(menu({ isRow: true }));
    await openMenu();
    await browserPage.getByRole("menuitem", { name: "Version history…" }).click();
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(spacePageHistoryAtom)).toEqual({
        environmentId,
        pageId: target.pageId,
      }),
    );
  });

  it("offers Review agent changes only with every flag review needs, and opens it for the page", async () => {
    reset();
    mocks.features = { pageDuplicate: true, pageHistory: true, agentReview: true };
    await using screen = await render(menu());
    await openMenu();
    expect(labels()).not.toContain("Review agent changes…");
    await userEvent.keyboard("{Escape}");

    mocks.features = {
      pageDuplicate: true,
      pageHistory: true,
      revisionActors: true,
      agentReview: true,
    };
    await screen.rerender(menu());
    await openMenu();
    await browserPage.getByRole("menuitem", { name: "Review agent changes…" }).click();
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(spaceAgentReviewAtom)).toEqual({
        environmentId,
        pageId: target.pageId,
      }),
    );
  });
});
