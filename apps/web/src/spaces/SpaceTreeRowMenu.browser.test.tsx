import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId, type SpacePageSummary } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  features: {} as Record<string, true>,
  duplicate: vi.fn(),
}));

vi.mock(import("./pageActions"), () => ({
  duplicateSpacePage: ((input: unknown) => {
    mocks.duplicate(input);
    return Promise.resolve(true);
  }) as never,
  useSpacesFeatures: (() => mocks.features) as never,
  setSpacePageTemplate: (() => Promise.resolve(true)) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  const allowed = { permissionAtom: () => Atom.make(true) };
  return {
    ...actual,
    useSpacesAvailability: () => "writable",
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      duplicatePage: allowed,
      movePage: allowed,
      trashPage: allowed,
    } as never,
  };
});

import { SpaceTreeRowMenu } from "./SpaceTreeRowMenu";

const environmentId = EnvironmentId.make("env");
const row: SpacePageSummary = {
  id: SpacePageId.make("page"),
  spaceId: SpaceId.make("space"),
  title: "Roadmap",
  revision: 1,
  rootOrder: "1",
  hasChildren: true,
  location: { kind: "root", spaceId: SpaceId.make("space"), order: "1" },
  createdAt: "2026-10-26T00:00:00.000Z",
  updatedAt: "2026-10-26T00:00:00.000Z",
};

function setup(features: Record<string, true>) {
  mocks.features = features;
  mocks.duplicate.mockReset();
}

const ui = (
  <SpaceTreeRowMenu
    environmentId={environmentId}
    page={row}
    parentPageId={null}
    version={2}
    tabIndex={0}
    onAction={() => {}}
    onNavigate={() => {}}
  />
);

describe("SpaceTreeRowMenu", () => {
  it("duplicates with and without sub-pages", async () => {
    setup({ pageDuplicate: true });
    await using _screen = await render(ui);
    await userEvent.click(page.getByRole("button", { name: "Page actions for Roadmap" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Duplicate", exact: true }));
    expect(mocks.duplicate).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: row, includeSubpages: true }),
    );
    await userEvent.click(page.getByRole("button", { name: "Page actions for Roadmap" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Duplicate without sub-pages" }));
    expect(mocks.duplicate).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: row, includeSubpages: false }),
    );
  });

  it("leaves out duplicate on a server without it and trash without recovery", async () => {
    setup({});
    await using _screen = await render(ui);
    await userEvent.click(page.getByRole("button", { name: "Page actions for Roadmap" }));
    await expect.element(page.getByRole("menuitem", { name: "Move to…" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Duplicate" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitem", { name: "Move to trash" }))
      .not.toBeInTheDocument();
  });
});
