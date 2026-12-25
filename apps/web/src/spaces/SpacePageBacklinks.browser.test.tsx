import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId, type SpacePageBacklink } from "@t2code/contracts/spaces";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage } from "vite-plus/test/browser";

import { render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  features: {} as Record<string, true>,
  data: {} as Record<string, unknown>,
}));

vi.mock(import("./pageActions"), () => ({
  useSpacesFeatures: (() => mocks.features) as never,
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQueryData: ((atom: string | null) =>
    atom === null ? null : (mocks.data[atom] ?? null)) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      pageBacklinks: () => "backlinks",
      list: () => "spaces",
    } as never,
  };
});

import { SpacePageBacklinks } from "./SpacePageBacklinks";

const environmentId = EnvironmentId.make("env");
const spaceId = SpaceId.make("space");
const otherSpaceId = SpaceId.make("other");
const pageId = SpacePageId.make("page");
const stamp = "2026-10-26T00:00:00.000Z";

const link = (id: string, title: string, inSpace = spaceId, icon?: string): SpacePageBacklink => ({
  mentions: 1,
  page: {
    id: SpacePageId.make(id),
    spaceId: inSpace,
    title,
    revision: 1,
    rootOrder: "1",
    createdAt: stamp,
    updatedAt: stamp,
    ...(icon ? { icon } : {}),
  },
});

function setup(result: { total: number; items: SpacePageBacklink[] } | null) {
  mocks.features = { backlinks: true };
  mocks.data = {
    spaces: {
      items: [
        { id: spaceId, title: "Home" },
        { id: otherSpaceId, title: "Archive" },
      ],
    },
    ...(result === null ? {} : { backlinks: { pageId, ...result } }),
  };
}

const view = (onOpenPage = vi.fn()) =>
  render(
    <SpacePageBacklinks
      environmentId={environmentId}
      pageId={pageId}
      spaceId={spaceId}
      onOpenPage={onOpenPage}
    />,
  );

describe("SpacePageBacklinks", () => {
  it("expands the pages that link here and opens one, naming other spaces", async () => {
    setup({ total: 2, items: [link("a", "Plan", spaceId, "📝"), link("b", "", otherSpaceId)] });
    const onOpenPage = vi.fn();
    await using _screen = await view(onOpenPage);
    const toggle = browserPage.getByRole("button", { name: "Linked from 2 pages" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    const rows = browserPage.getByRole("listitem");
    await expect.element(rows.first()).toBeVisible();
    expect(rows.first().element().textContent).toBe("📝Plan");
    expect(rows.last().element().textContent).toBe("Untitled pageArchive");
    await browserPage.getByRole("button", { name: /Untitled page/ }).click();
    expect(onOpenPage).toHaveBeenCalledWith({
      environmentId,
      spaceId: otherSpaceId,
      pageId: "b",
    });
  });

  it("uses the singular for one page and a plus sign at the count cap", async () => {
    setup({ total: 1, items: [link("a", "Plan")] });
    await using screen = await view();
    await expect
      .element(browserPage.getByRole("button", { name: "Linked from 1 page" }))
      .toBeVisible();
    setup({ total: 1000, items: [link("a", "Plan")] });
    await screen.rerender(
      <SpacePageBacklinks
        environmentId={environmentId}
        pageId={pageId}
        spaceId={spaceId}
        onOpenPage={() => {}}
      />,
    );
    await expect
      .element(browserPage.getByRole("button", { name: "Linked from 1,000+ pages" }))
      .toBeVisible();
  });

  it("is hidden when nothing links here, while loading, and on a server without backlinks", async () => {
    setup({ total: 0, items: [] });
    await using zero = await view();
    expect(zero.container.querySelector("button")).toBeNull();
    await zero.unmount();

    setup(null);
    await using loading = await view();
    expect(loading.container.querySelector("button")).toBeNull();
    await loading.unmount();

    setup({ total: 3, items: [link("a", "Plan")] });
    mocks.features = {};
    await using old = await view();
    expect(old.container.querySelector("button")).toBeNull();
  });
});
