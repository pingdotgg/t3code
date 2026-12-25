import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { RECENTS_COLLAPSED_KEY } from "./SpacesSidebarGroups";

const environmentId = EnvironmentId.make("env");
const now = "2026-10-26T00:00:00.000Z";
const space = (id: string, title: string) => ({
  id: SpaceId.make(id),
  title,
  isDefault: false,
  revision: 1,
  rootOrderRevision: 1,
  createdAt: now,
  updatedAt: now,
});
const pageItem = (id: string, title: string) => ({
  page: {
    id: SpacePageId.make(id),
    spaceId: SpaceId.make("b"),
    title,
    revision: 1,
    rootOrder: "1",
    createdAt: now,
    updatedAt: now,
  },
});
const loaded = (data: unknown) => ({
  data,
  error: null,
  failure: null,
  isPending: false,
  isSuccess: true,
  refresh: () => {},
});

const mocks = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  queries: {} as Record<string, unknown>,
  dispatch: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useParams: (() => mocks.params) as never,
  useSearch: (() => ({})) as never,
}));
vi.mock(import("../commandPaletteStore"), () => ({
  dispatchCommandPalette: ((action: unknown) => mocks.dispatch(action)) as never,
}));
vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((key: string | null) => mocks.queries[key ?? ""] ?? loaded(null)) as never,
}));
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => environmentId,
  useEnvironment: (() => ({
    serverConfig: {
      environment: {
        capabilities: {
          spaces: {
            version: 2,
            features: { pins: true, recents: true, allPages: true },
            limits: {},
          },
        },
      },
    },
  })) as never,
}));
vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useSpacesEnvironments: (() => [{ environmentId, label: "Local" }]) as never,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      treeLive: () => Atom.make(0),
      list: () => "spaces",
      pins: () => "pins",
      recents: () => "recents",
    } as never,
  };
});
vi.mock(import("../components/sidebar/SidebarChrome"), () => ({
  SidebarChromeHeader: (() => null) as never,
  SidebarChromeFooter: (() => null) as never,
}));
vi.mock(import("./SpaceCreateControls"), () => ({
  SidebarCreateControls: () => <button type="button">Create</button>,
  NewSpaceButton: (() => null) as never,
}));
vi.mock(import("./SpaceLibraryControls"), () => ({
  default: () => <button type="button">Space actions</button>,
}));
vi.mock(import("./SpacePageTree"), () => ({
  SpacePageTree: ({ header, footer }: { header?: React.ReactNode; footer?: React.ReactNode }) => (
    <div>
      {header}
      <div>Open space tree</div>
      {footer}
    </div>
  ),
}));

import { SpacesSidebar } from "./SpacesSidebar";

function setup(options: { open?: string; pins?: boolean } = {}) {
  localStorage.removeItem(RECENTS_COLLAPSED_KEY);
  mocks.dispatch.mockReset();
  mocks.params = options.open ? { environmentId, spaceId: options.open } : {};
  mocks.queries = {
    spaces: loaded({
      items: [space("a", "Alpha"), space("b", "Beta"), space("c", "Gamma")],
      nextCursor: null,
    }),
    pins: loaded({ items: options.pins ? [pageItem("p", "Starred page")] : [], nextCursor: null }),
    recents: loaded({ items: [pageItem("r", "Recent page")], nextCursor: null }),
  };
}

const ui = (
  <SidebarProvider defaultOpen>
    <SpacesSidebar />
  </SidebarProvider>
);

const positions = (container: HTMLElement, labels: readonly string[]) => {
  const text = container.textContent ?? "";
  return labels.map((label) => text.indexOf(label));
};

describe("SpacesSidebar", () => {
  it("lists create, search, library links, favorites, recents, then spaces, and Search opens the page palette", async () => {
    setup({ pins: true });
    await using screen = await render(ui);
    await expect.element(page.getByText("Recent page")).toBeVisible();
    const order = positions(screen.container, [
      "Search",
      "All pages",
      "Favorites",
      "Starred page",
      "Recents",
      "Recent page",
      "Alpha",
    ]);
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    await userEvent.click(page.getByRole("button", { name: "Search" }));
    expect(mocks.dispatch).toHaveBeenCalledWith({ _tag: "OpenSpacePages" });
  });

  it("explains an empty Favorites list", async () => {
    setup();
    await using _screen = await render(ui);
    await expect.element(page.getByText("Star a page to add it here")).toBeVisible();
  });

  it("keeps Recents collapsed across a remount", async () => {
    setup();
    await using first = await render(ui);
    await userEvent.click(page.getByRole("button", { name: "Recents" }));
    await expect.element(page.getByText("Recent page")).not.toBeInTheDocument();
    await first.unmount();
    await using _second = await render(ui);
    await expect.element(page.getByRole("button", { name: "Recents" })).toBeVisible();
    await expect.element(page.getByText("Recent page")).not.toBeInTheDocument();
  });

  it("puts the open space's tree directly under its row, with the other spaces around it", async () => {
    setup({ open: "b" });
    await using screen = await render(ui);
    await expect.element(page.getByText("Open space tree")).toBeVisible();
    const [alpha, beta, tree, gamma] = positions(screen.container, [
      "Alpha",
      "Beta",
      "Open space tree",
      "Gamma",
    ]);
    expect(alpha).toBeLessThan(beta ?? -1);
    expect(beta).toBeLessThan(tree ?? -1);
    expect(tree).toBeLessThan(gamma ?? -1);
    expect(screen.container.textContent?.match(/Open space tree/g)).toHaveLength(1);
    await expect.element(page.getByRole("button", { name: "Space actions" })).toBeVisible();
  });
});
