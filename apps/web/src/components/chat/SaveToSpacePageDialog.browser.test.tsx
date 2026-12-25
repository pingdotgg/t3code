import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("env");
const spaceId = SpaceId.make("space");
const summary = (id: string, title: string) => ({
  id: SpacePageId.make(id),
  spaceId,
  title,
  revision: 1,
  rootOrder: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
});

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  search: vi.fn(),
  capability: {} as unknown,
  availability: "writable",
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: { environment: { capabilities: { spaces: mocks.capability } } },
  })) as never,
}));

vi.mock(import("@t2code/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: mocks.search as never,
}));

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { items: [{ id: spaceId, title: "Space" }], defaultSpaceId: spaceId },
  })) as never,
  useEnvironmentQueryData: (() => ({
    items: [{ page: summary("recent", "Recent notes") }],
  })) as never,
}));

vi.mock(import("~/state/spaces"), async (original) => {
  const actual = await original();
  const allowed = { permissionAtom: () => Atom.make(true) };
  return {
    ...actual,
    useSpacesAvailability: (() => mocks.availability) as never,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      appendBlocks: allowed,
      createPage: allowed,
      list: () => "list",
      recents: () => "recents",
      search: "search",
    } as never,
  };
});

vi.mock(import("~/spaces/agent/saveToPage"), () => ({
  saveMessageToSpacePage: ((input: unknown) => {
    mocks.save(input);
    return Promise.resolve(true);
  }) as never,
}));

import { SaveToSpacePageButton } from "./SaveToSpacePageDialog";

const features = {
  appendBlocks: true,
  pageDuplicate: true,
  search: true,
  recents: true,
  pageLibrary: true,
};
const text = "# Trip plan\n\nPack light.";

function reset(
  options: { version?: number; availability?: string; features?: Record<string, true> } = {},
) {
  mocks.save.mockReset();
  mocks.search.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { items: [{ page: summary("hit", "Roadmap") }, { page: summary("hit", "Roadmap") }] },
  });
  mocks.capability = {
    version: options.version ?? 2,
    features: options.features ?? features,
    limits: { maxTitleBytes: 512 },
  };
  mocks.availability = options.availability ?? "writable";
}

const ui = (
  <AppAtomRegistryProvider>
    <SaveToSpacePageButton
      environmentId={environmentId}
      threadRef={{ environmentId, threadId: ThreadId.make("thread") }}
      text={text}
    />
  </AppAtomRegistryProvider>
);

describe("Save to page", () => {
  it("is absent without Spaces v2 or write access", async () => {
    reset({ version: 1 });
    await using first = await render(ui);
    await expect
      .element(first.getByRole("button", { name: "Save to page…" }))
      .not.toBeInTheDocument();
    reset({ availability: "read-only" });
    await using second = await render(ui);
    await expect
      .element(second.getByRole("button", { name: "Save to page…" }))
      .not.toBeInTheDocument();
  });

  it("is absent on a server that takes neither a new page with blocks nor an append", async () => {
    reset({ features: { search: true, recents: true } });
    await using screen = await render(ui);
    await expect
      .element(screen.getByRole("button", { name: "Save to page…" }))
      .not.toBeInTheDocument();
  });

  it("offers only a new page when the server cannot append", async () => {
    reset({ features: { pageDuplicate: true } });
    await using screen = await render(ui, { router: "/" });
    await userEvent.click(screen.getByRole("button", { name: "Save to page…" }));
    await expect.element(page.getByRole("textbox", { name: "Page title" })).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Add to a page" })).toBeDisabled();
  });

  it("offers only adding to a page when the server cannot take a new page with blocks", async () => {
    reset({ features: { appendBlocks: true, recents: true } });
    await using screen = await render(ui, { router: "/" });
    await userEvent.click(screen.getByRole("button", { name: "Save to page…" }));
    await expect.element(page.getByRole("textbox", { name: "Search pages" })).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "New page" })).toBeDisabled();
  });

  it("adds the message to the page chosen from a search", async () => {
    reset();
    await using screen = await render(ui, { router: "/" });
    await userEvent.click(screen.getByRole("button", { name: "Save to page…" }));
    await userEvent.click(page.getByRole("button", { name: "Recent notes" }));
    await userEvent.type(page.getByRole("textbox", { name: "Search pages" }), "road");
    await userEvent.click(page.getByRole("button", { name: "Roadmap" }));
    expect(page.getByRole("button", { name: "Roadmap" }).elements()).toHaveLength(1);
    await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        markdown: text,
        target: { kind: "page", page: { id: "hit", spaceId, title: "Roadmap" } },
      }),
    );
    expect(mocks.search).toHaveBeenCalledWith(
      expect.anything(),
      "search",
      { environmentId, input: { environmentId, query: "road", prefix: true, limit: 20 } },
      { reportFailure: false },
    );
  });

  it("creates a new page with the title taken from the message", async () => {
    reset();
    await using screen = await render(ui, { router: "/" });
    await userEvent.click(screen.getByRole("button", { name: "Save to page…" }));
    await userEvent.click(page.getByRole("button", { name: "New page" }));
    await expect
      .element(page.getByRole("textbox", { name: "Page title" }))
      .toHaveValue("Trip plan");
    await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kind: "new",
          space: { id: spaceId, title: "Space" },
          title: "Trip plan",
        },
      }),
    );
  });
});
