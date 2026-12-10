import { EnvironmentId } from "@t2code/contracts";
import { SpaceId, SpacePageId } from "@t2code/contracts/spaces";
import type { SpaceRootReorder } from "@t2code/client-runtime/spaces";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  owner: {} as unknown,
  queries: {} as Record<string, unknown>,
  createRootPage: vi.fn(),
  duplicate: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => mocks.navigate) as never,
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((key: string | null) => mocks.queries[key ?? ""] ?? {}) as never,
}));

vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: { environment: { capabilities: { spaces: { version: 2, limits: {} } } } },
  })) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  const allowed = { permissionAtom: () => Atom.make(true) };
  return {
    ...actual,
    useSpacesAvailability: () => "writable",
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      createPage: allowed,
      duplicatePage: allowed,
      list: () => "catalog",
      pages: () => "pages",
      templates: () => "templates",
    } as never,
  };
});

vi.mock(import("./pageActions"), () => ({
  duplicateSpacePage: ((input: unknown) => {
    mocks.duplicate(input);
    return Promise.resolve(true);
  }) as never,
  useSpacesFeatures: (() => ({ pageDuplicate: true })) as never,
  setSpacePageTemplate: (() => Promise.resolve(true)) as never,
}));

vi.mock(import("./sessionRuntime"), () => ({
  spaceRootReorder: (() => mocks.owner) as never,
}));

import { CreatePageButton, CreateStatus } from "./SpaceCreateControls";

const environmentId = EnvironmentId.make("env");
const spaceId = SpaceId.make("space");
const created = { id: SpacePageId.make("new"), spaceId };

function setup(snapshot: { busy: boolean; pending: boolean }) {
  const state = {
    busy: snapshot.busy,
    hydrated: true,
    error: null,
    journal: { pending: snapshot.pending ? {} : null },
    libraryResult: { page: created },
  };
  mocks.owner = {
    subscribe: () => () => {},
    getSnapshot: () => state,
    hydrate: async () => {},
    createRootPage: mocks.createRootPage,
  } as unknown as SpaceRootReorder;
  mocks.createRootPage.mockReset();
  mocks.duplicate.mockReset();
  mocks.navigate.mockReset();
  const loaded = (data: unknown) => ({ data, isSuccess: true, isPending: false, error: null });
  mocks.queries = {
    pages: loaded({ space: { id: spaceId, title: "Space", rootOrderRevision: 1 } }),
    templates: loaded({
      items: [{ page: { id: "template", spaceId: "other", title: "Weekly review" } }],
      nextCursor: null,
    }),
  };
}

describe("CreateStatus", () => {
  it("stays quiet while the operation that owns the pending entry is still running", async () => {
    setup({ busy: true, pending: true });
    await using screen = await render(<CreateStatus environmentId={environmentId} />);
    await expect
      .element(screen.getByText("A library change is waiting for confirmation."))
      .not.toBeInTheDocument();
  });

  it("offers to finish a leftover pending change once nothing is running", async () => {
    setup({ busy: false, pending: true });
    await using screen = await render(<CreateStatus environmentId={environmentId} />);
    await expect
      .element(screen.getByText("A library change is waiting for confirmation."))
      .toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Finish it" })).toBeInTheDocument();
  });
});

describe("From template", () => {
  const ui = (
    <CreatePageButton environmentId={environmentId} spaceId={spaceId} label="Create" fromTemplate />
  );
  const openPicker = async () => {
    await userEvent.click(page.getByRole("button", { name: "More ways to create" }));
    await userEvent.click(page.getByRole("menuitem", { name: "From template…" }));
  };

  it("creates a page from a starter with its blocks", async () => {
    setup({ busy: false, pending: false });
    await using _screen = await render(ui);
    await openPicker();
    await userEvent.click(page.getByRole("button", { name: "Meeting notes" }));
    await vi.waitFor(() => expect(mocks.createRootPage).toHaveBeenCalledTimes(1));
    const [space, title, blocks] = mocks.createRootPage.mock.calls[0] ?? [];
    expect(space).toMatchObject({ id: spaceId });
    expect(title).toBe("Meeting notes");
    expect(blocks.length).toBeGreaterThan(0);
  });

  it("duplicates a user template into the current space", async () => {
    setup({ busy: false, pending: false });
    await using _screen = await render(ui);
    await openPicker();
    await userEvent.click(page.getByRole("button", { name: "Weekly review" }));
    expect(mocks.duplicate).toHaveBeenCalledWith(
      expect.objectContaining({
        page: expect.objectContaining({ id: "template" }),
        includeSubpages: true,
        title: "Weekly review",
        destination: { spaceId },
      }),
    );
    expect(mocks.createRootPage).not.toHaveBeenCalled();
  });
});
