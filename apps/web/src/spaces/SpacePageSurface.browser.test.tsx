import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId, type SpacePageSummary } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { PAGE_WIDTH_STORAGE_KEY } from "./pageWidth";

import { render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  query: {} as Record<string, unknown>,
  documentMounted: vi.fn(),
  features: {} as Record<string, true>,
  data: {} as Record<string, unknown>,
  shell: null as unknown,
  providers: new Map<string, unknown[]>(),
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => mocks.query) as never,
  useEnvironmentQueryData: ((atom: string | null) =>
    atom === null ? null : (mocks.data[atom] ?? null)) as never,
}));

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShell: (() => mocks.shell) as never,
}));

vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    connection: { phase: "connected" },
    serverConfig: {
      environment: { capabilities: { spaces: { version: 2, features: mocks.features } } },
    },
  })) as never,
  useEnvironmentProviders: (() => mocks.providers) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useSpacesAvailability: () => "writable",
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      location: () => "location-query",
      pageRevisions: () => "revisions",
      pageSessions: () => "sessions",
      recordRecent: { permissionAtom: () => Atom.make(false) },
    } as never,
  };
});

vi.mock(import("./SpaceDocumentSurface"), () => ({
  SpaceDocumentSurface: ({ agentChanges }: { agentChanges?: ReadonlySet<string> | undefined }) => {
    useState(() => mocks.documentMounted());
    return <div data-testid="document" data-changed={[...(agentChanges ?? [])].join(",")} />;
  },
}));
vi.mock(import("./SpacePinButton"), () => ({ SpacePinButton: () => null }));
vi.mock(import("./SpacePageShareStatus"), () => ({ SpacePageShareStatus: () => null }));
vi.mock(import("./SpaceLibraryControls"), () => ({
  PageTitleField: () => <h1>Page title</h1>,
  PageIconField: () => null,
}));
vi.mock(import("./SpaceRecoveryControls"), () => ({ default: () => null }));
vi.mock(import("./SpaceStructureControls"), () => ({ default: () => <></> }));

import SpacePageSurface from "./SpacePageSurface";

const environmentId = EnvironmentId.make("env");
const target = {
  environmentId,
  spaceId: SpaceId.make("space"),
  pageId: SpacePageId.make("page"),
};
const page: SpacePageSummary = {
  id: target.pageId,
  spaceId: target.spaceId,
  title: "Page",
  revision: 1,
  rootOrder: "1",
  createdAt: "2026-10-26T00:00:00.000Z",
  updatedAt: "2026-10-26T00:00:00.000Z",
};
const space = {
  id: target.spaceId,
  title: "Space",
  revision: 1,
  rootOrderRevision: 1,
  isDefault: true,
  createdAt: page.createdAt,
  updatedAt: page.updatedAt,
};

const loaded = () => ({
  isSuccess: true,
  isPending: false,
  error: null,
  data: { current: () => ({ page, space, ancestors: [] }) },
});

function revisions(
  entries: Array<{ revision: number; actor: unknown; blockIds?: string[]; blockCount?: number }>,
) {
  mocks.data = {
    revisions: {
      pageId: page.id,
      revision: entries[0]?.revision ?? 1,
      entries: entries.map((entry) => ({
        createdAt: page.updatedAt,
        blockIds: [],
        blockCount: 0,
        ...entry,
      })),
    },
  };
}

function setup() {
  mocks.documentMounted.mockReset();
  mocks.features = {};
  mocks.data = {};
  mocks.shell = null;
  mocks.providers = new Map();
  localStorage.removeItem("t2:spaces:seen-revisions");
  mocks.query = { isSuccess: false, isPending: true, error: null, data: undefined };
}

describe("SpacePageSurface", () => {
  it("keeps the same document mounted while the page location loads", async () => {
    setup();
    await using screen = await render(<SpacePageSurface target={target} fullPage />);
    await expect.element(screen.getByRole("status", { name: "Loading page" })).toBeInTheDocument();
    const loading = screen.getByTestId("document").element();

    mocks.query = {
      isSuccess: true,
      isPending: false,
      error: null,
      data: { current: () => ({ page, space, ancestors: [] }) },
    };
    await screen.rerender(<SpacePageSurface target={target} fullPage />);

    await expect
      .element(screen.getByRole("status", { name: "Loading page" }))
      .not.toBeInTheDocument();
    expect(screen.getByTestId("document").element()).toBe(loading);
    expect(mocks.documentMounted).toHaveBeenCalledTimes(1);
  });

  it("shows one page menu in the header and drops the column cap for a full-width page", async () => {
    setup();
    mocks.query = {
      isSuccess: true,
      isPending: false,
      error: null,
      data: { current: () => ({ page, space, ancestors: [] }) },
    };
    using _storage = {
      [Symbol.dispose]: () => localStorage.removeItem(PAGE_WIDTH_STORAGE_KEY),
    };
    await using screen = await render(<SpacePageSurface target={target} fullPage />);
    await expect.element(screen.getByRole("button", { name: "More actions" })).toBeVisible();
    expect(
      screen.container.querySelectorAll("header button[aria-label='More actions']"),
    ).toHaveLength(1);
    const column = () => screen.getByTestId("document").element().closest(".mx-auto");
    expect(column()?.classList).toContain("max-w-3xl");

    localStorage.setItem(PAGE_WIDTH_STORAGE_KEY, JSON.stringify([page.id]));
    await screen.rerender(<SpacePageSurface target={target} fullPage />);
    await vi.waitFor(() => expect(column()?.classList).toContain("max-w-none"));
    expect(column()?.classList).not.toContain("max-w-3xl");
  });

  it("names who saved the page when the server records actors", async () => {
    setup();
    mocks.query = loaded();
    mocks.features = { revisionActors: true };
    revisions([{ revision: 1, actor: { kind: "user" } }]);
    {
      await using screen = await render(<SpacePageSurface target={target} fullPage />);
      await expect.element(screen.getByText(/Edited by you/)).toBeVisible();
    }
    revisions([{ revision: 1, actor: null }]);
    {
      await using screen = await render(<SpacePageSurface target={target} fullPage />);
      await expect.element(screen.getByText(/Edited ·/)).toBeVisible();
      expect(screen.container.textContent).not.toContain("Edited by");
    }
    revisions([{ revision: 1, actor: { kind: "agent" } }]);
    {
      await using screen = await render(<SpacePageSurface target={target} fullPage />);
      await expect.element(screen.getByText(/Edited by an agent/)).toBeVisible();
    }
  });

  it("links an agent edit to its thread under the provider's name", async () => {
    setup();
    mocks.query = loaded();
    mocks.features = { revisionActors: true };
    revisions([{ revision: 1, actor: { kind: "agent", threadId: "thread-1" } }]);
    mocks.shell = {
      environmentId,
      id: "thread-1",
      title: "Tidy the notes",
      runtime: null,
      modelSelection: { instanceId: "claudeAgent", model: "haiku" },
    };
    mocks.providers = new Map([
      [
        environmentId,
        [{ instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude" }],
      ],
    ]);
    await using screen = await render(<SpacePageSurface target={target} fullPage />);
    const link = screen.getByRole("link", { name: "Claude" });
    await expect.element(link).toBeVisible();
    expect(link.element().getAttribute("href")).toContain("thread-1");
  });

  it("keeps today's Edited line on a server that does not record actors", async () => {
    setup();
    mocks.query = loaded();
    revisions([{ revision: 1, actor: { kind: "user" } }]);
    await using screen = await render(<SpacePageSurface target={target} fullPage />);
    await expect.element(screen.getByText(/^Edited /)).toBeVisible();
    expect(screen.container.textContent).not.toContain("Edited by");
  });

  it("counts blocks agents changed since this device last looked, and Clear dismisses them", async () => {
    setup();
    mocks.query = loaded();
    mocks.features = { revisionActors: true };
    revisions([
      { revision: 3, actor: { kind: "agent" }, blockIds: ["b1", "b2"], blockCount: 2 },
      { revision: 2, actor: { kind: "user" }, blockIds: ["b3"], blockCount: 1 },
      { revision: 1, actor: { kind: "agent" }, blockIds: ["b4"], blockCount: 1 },
    ]);
    localStorage.setItem(
      "t2:spaces:seen-revisions",
      JSON.stringify({ [`${environmentId}:${page.id}`]: 1 }),
    );
    await using screen = await render(<SpacePageSurface target={target} fullPage />);
    await expect.element(screen.getByText("2 changed by agents")).toBeVisible();
    expect(screen.getByTestId("document").element().getAttribute("data-changed")).toBe("b1,b2");

    await screen.getByRole("button", { name: "Clear" }).click();
    await expect.element(screen.getByText("2 changed by agents")).not.toBeInTheDocument();
    expect(screen.getByTestId("document").element().getAttribute("data-changed")).toBe("");
    expect(
      JSON.parse(localStorage.getItem("t2:spaces:seen-revisions") ?? "{}")[
        `${environmentId}:${page.id}`
      ],
    ).toBe(3);
  });

  it("shows a first visit without highlights", async () => {
    setup();
    mocks.query = loaded();
    mocks.features = { revisionActors: true };
    revisions([{ revision: 2, actor: { kind: "agent" }, blockIds: ["b1"], blockCount: 1 }]);
    await using screen = await render(<SpacePageSurface target={target} fullPage />);
    await expect.element(screen.getByTestId("document")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("changed by agents");
  });
});
