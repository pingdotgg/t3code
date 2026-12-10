import { EnvironmentId } from "@t2code/contracts";
import { SpaceId, SpacePageId, type SpacePageSummary } from "@t2code/contracts/spaces";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  duplicate: vi.fn(),
  template: vi.fn(),
  features: {} as Record<string, true>,
  dirty: false,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      duplicatePage: { permissionAtom: () => Atom.make(true) },
      setPageTemplate: { permissionAtom: () => Atom.make(true) },
    } as never,
  };
});

vi.mock(import("./pageActions"), () => ({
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
});
