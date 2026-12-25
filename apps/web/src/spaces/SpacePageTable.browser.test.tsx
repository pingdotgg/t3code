import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceCursor, SpaceId, SpacePageId, type SpacePageSummary } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { useImperativeHandle } from "react";
import { describe, expect, it, vi, type Mock } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";

interface WindowInput {
  readonly spaceId?: string;
  readonly sort?: { by: string; direction: string };
  readonly cursor?: string;
}
interface Mocked {
  features: Record<string, true>;
  windowFor: (input: WindowInput) => unknown;
  cache: Map<string, unknown>;
  inputs: WindowInput[];
  fetched: WindowInput[];
  search: Mock<(input: unknown) => Promise<unknown>>;
  duplicate: Mock<(input: unknown) => Promise<boolean>>;
  openMove: Mock<() => void>;
  trash: Mock<() => void>;
}
const mocks = vi.hoisted((): Mocked => ({
  features: {},
  windowFor: () => null,
  cache: new Map(),
  inputs: [],
  fetched: [],
  search: vi.fn(),
  duplicate: vi.fn(),
  openMove: vi.fn(),
  trash: vi.fn(),
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { input: WindowInput } | null) => {
    const key = JSON.stringify(atom?.input);
    if (atom && !mocks.cache.has(key)) mocks.cache.set(key, mocks.windowFor(atom.input));
    if (atom) mocks.inputs.push(atom.input);
    return {
      data: atom ? mocks.cache.get(key) : null,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
      dataUpdatedAt: 0,
      refresh: vi.fn(),
    };
  }) as never,
}));

vi.mock(import("@t2code/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  executeAtomQuery: (async (_registry: unknown, atom: { input: WindowInput }) => {
    mocks.fetched.push(atom.input);
    return { _tag: "Success", value: mocks.windowFor(atom.input) };
  }) as never,
  runAtomCommand: (async (_registry: unknown, _command: unknown, request: { input: unknown }) => ({
    _tag: "Success",
    value: await mocks.search(request.input),
  })) as never,
}));

vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: { environment: { capabilities: { spaces: { limits: { maxListRows: 50 } } } } },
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
      allPages: (request: { input: unknown }) => ({ input: request.input }),
      pages: (request: { input: unknown }) => ({ input: request.input }),
      duplicatePage: allowed,
      movePage: allowed,
      trashPage: allowed,
    } as never,
  };
});

vi.mock(import("./pageActions"), async (original) => ({
  ...(await original()),
  useSpacesFeatures: (() => mocks.features) as never,
  duplicateSpacePage: mocks.duplicate as never,
}));

vi.mock(import("./SpacePinButton"), () => ({ SpacePinButton: () => null }));
vi.mock(import("./SpaceStructureControls"), () => ({
  default: ({ ref }: { ref?: React.Ref<{ openMove(): void; openChild(): void }> }) => {
    useImperativeHandle(ref, () => ({ openMove: mocks.openMove, openChild: () => {} }));
    return <></>;
  },
}));
vi.mock(import("./SpaceRecoveryControls"), () => ({
  default: ({ ref }: { ref?: React.Ref<{ trash(): void; openTrash(): void }> }) => {
    useImperativeHandle(ref, () => ({ trash: mocks.trash, openTrash: () => {} }));
    return <></>;
  },
}));

import { SpacePageTable } from "./SpacePageTable";

const environmentId = EnvironmentId.make("env");
const spaceId = SpaceId.make("space");
const at = "2026-10-26T00:00:00.000Z";
const summary = (id: string, title: string): SpacePageSummary => ({
  id: SpacePageId.make(id),
  spaceId,
  title,
  revision: 1,
  rootOrder: "1",
  createdAt: at,
  updatedAt: at,
});
const row = (id: string, title: string, parentTitle?: string) => ({
  page: summary(id, title),
  spaceTitle: "Work",
  ...(parentTitle ? { parentTitle } : {}),
});

// Location and Created are columns of a wide table; a phone shows Name and Edited.
const wide = () => browserPage.viewport(1280, 800);

function setup(options: {
  features?: Mocked["features"];
  windowFor: Mocked["windowFor"];
  hits?: ReadonlyArray<{ id: string; title: string; snippet: string }>;
}) {
  mocks.features = options.features ?? { pageLibrary: true };
  mocks.windowFor = options.windowFor;
  mocks.cache.clear();
  mocks.inputs.length = 0;
  mocks.fetched.length = 0;
  mocks.duplicate.mockReset().mockResolvedValue(true);
  mocks.openMove.mockReset();
  mocks.trash.mockReset();
  mocks.search.mockReset().mockResolvedValue({
    catalogRevision: 1,
    nextCursor: null,
    items: (options.hits ?? []).map((hit) => ({
      page: summary(hit.id, hit.title),
      snippet: hit.snippet,
    })),
  });
}

describe("SpacePageTable", () => {
  it("shows where a page lives next to when it was edited and created", async () => {
    setup({
      windowFor: () => ({
        items: [row("a", "Launch plan", "Roadmap"), row("b", "Notes")],
        catalogRevision: 1,
        nextCursor: null,
      }),
    });
    await wide();
    await using screen = await render(<SpacePageTable environmentId={environmentId} />);
    await expect.element(screen.getByText("Work / Roadmap")).toBeInTheDocument();
    await expect.element(screen.getByText("Launch plan")).toBeInTheDocument();
    await expect.element(screen.getByText("Created")).toBeInTheDocument();
  });

  it("sorts from the column headers and flips the direction on a second click", async () => {
    setup({
      windowFor: (input) => ({
        items:
          input.sort?.by === "title"
            ? [row("b", "Alpha"), row("a", "Zulu")]
            : [row("a", "Zulu"), row("b", "Alpha")],
        catalogRevision: 1,
        nextCursor: null,
      }),
    });
    await wide();
    await using screen = await render(<SpacePageTable environmentId={environmentId} />);
    const sortOf = (label: string) =>
      screen
        .getByRole("button", { name: label })
        .element()
        .closest("th")
        ?.getAttribute("aria-sort");
    await vi.waitFor(() => expect(sortOf("Edited")).toBe("descending"));
    expect(sortOf("Name")).toBe("none");
    await userEvent.click(screen.getByRole("button", { name: "Name" }));
    await vi.waitFor(() => expect(sortOf("Name")).toBe("ascending"));
    expect(sortOf("Edited")).toBe("none");
    expect(mocks.inputs.at(-1)?.sort).toEqual({ by: "title", direction: "asc" });
    await userEvent.click(screen.getByRole("button", { name: "Name" }));
    await vi.waitFor(() => expect(sortOf("Name")).toBe("descending"));
    expect(mocks.inputs.at(-1)?.sort).toEqual({ by: "title", direction: "desc" });
  });

  it("loads the next window when the end scrolls into view and stops at the last one", async () => {
    const first = Array.from({ length: 12 }, (_, index) => row(`p${index}`, `Page ${index}`));
    setup({
      windowFor: (input) =>
        input.cursor
          ? { items: [row("last", "Final page")], catalogRevision: 1, nextCursor: null }
          : { items: first, catalogRevision: 1, nextCursor: SpaceCursor.make("c1") },
    });
    const container = document.createElement("div");
    container.style.cssText = "height:120px;overflow:auto";
    await using screen = await render(<SpacePageTable environmentId={environmentId} />, {
      container,
    });
    await expect.element(screen.getByText("Page 0")).toBeInTheDocument();
    expect(mocks.fetched).toEqual([]);
    container.scrollTop = container.scrollHeight;
    await expect.element(screen.getByText("Final page")).toBeInTheDocument();
    expect(mocks.fetched).toEqual([
      { environmentId, limit: 50, sort: { by: "edited", direction: "desc" }, cursor: "c1" },
    ]);
    expect(screen.getByText("Page 0")).toBeInTheDocument();
  });

  it("falls back to the space's own pages, without sorting, on a server without the library", async () => {
    setup({
      features: {},
      windowFor: () => ({
        space: { title: "Work" },
        items: [summary("a", "Launch plan")],
        catalogRevision: 1,
        nextCursor: null,
      }),
    });
    await using screen = await render(
      <SpacePageTable environmentId={environmentId} spaceId={spaceId} />,
    );
    await expect.element(screen.getByText("Launch plan")).toBeInTheDocument();
    await expect.element(screen.getByText("Work")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Name" }).elements()).toHaveLength(0);
    expect(mocks.inputs.at(-1)).toEqual({ environmentId, spaceId, limit: 50 });
  });

  it("searches as you type, one row per page, and returns to the list when cleared", async () => {
    setup({
      features: { pageLibrary: true, search: true },
      windowFor: () => ({
        items: [row("a", "Launch plan")],
        catalogRevision: 1,
        nextCursor: null,
      }),
      hits: [
        { id: "d", title: "Deployment", snippet: "how we deploy" },
        { id: "d", title: "Deployment", snippet: "deploy checklist" },
        { id: "e", title: "Deploy log", snippet: "last deploy" },
      ],
    });
    await using screen = await render(<SpacePageTable environmentId={environmentId} />);
    const box = screen.getByRole("searchbox", { name: "Search pages" });
    await userEvent.fill(box, "deplo");
    await expect.element(screen.getByText("how we deploy")).toBeInTheDocument();
    expect(screen.getByRole("row").elements()).toHaveLength(3);
    expect(screen.getByText("deploy checklist").elements()).toHaveLength(0);
    expect(mocks.search).toHaveBeenCalledTimes(1);
    expect(mocks.search).toHaveBeenCalledWith(
      expect.objectContaining({ query: "deplo", prefix: true }),
    );
    expect(screen.getByText("Launch plan").elements()).toHaveLength(0);
    await userEvent.fill(box, "");
    await expect.element(screen.getByText("Launch plan")).toBeInTheDocument();
  });

  it("offers open, duplicate, move and trash from a row", async () => {
    setup({
      features: { pageLibrary: true, pageDuplicate: true, recovery: true },
      windowFor: () => ({ items: [row("a", "Launch plan")], catalogRevision: 1, nextCursor: null }),
    });
    await using screen = await render(<SpacePageTable environmentId={environmentId} />);
    const trigger = screen.getByRole("button", { name: "Actions for Launch plan" });
    await userEvent.click(trigger);
    await expect.element(browserPage.getByRole("menuitem", { name: "Open" })).toBeInTheDocument();
    await userEvent.click(browserPage.getByRole("menuitem", { name: "Duplicate" }));
    expect(mocks.duplicate).toHaveBeenCalledWith(
      expect.objectContaining({
        includeSubpages: true,
        page: expect.objectContaining({ id: "a" }),
      }),
    );
    await userEvent.click(trigger);
    await userEvent.click(browserPage.getByRole("menuitem", { name: "Move to…" }));
    await vi.waitFor(() => expect(mocks.openMove).toHaveBeenCalledTimes(1));
    await userEvent.click(trigger);
    await userEvent.click(browserPage.getByRole("menuitem", { name: "Move to trash" }));
    await vi.waitFor(() => expect(mocks.trash).toHaveBeenCalledTimes(1));
  });
});
