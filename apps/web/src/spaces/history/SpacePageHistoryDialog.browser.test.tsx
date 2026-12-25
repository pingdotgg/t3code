import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceBlockId,
  SpaceCursorStaleError,
  SpacePageId,
  type SpaceBlock,
} from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  features: {} as Record<string, true>,
  queries: {} as Record<string, unknown>,
  saved: true,
  command: vi.fn(),
  toast: vi.fn(),
}));

vi.mock(import("../pageActions"), async (original) => ({
  ...(await original()),
  useSpacesFeatures: (() => mocks.features) as never,
  saveOpenDocument: (() => Promise.resolve(mocks.saved)) as never,
}));

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: string | null) => {
    const entry = atom === null ? undefined : mocks.queries[atom];
    return { data: entry ?? null, error: null, isPending: entry === undefined };
  }) as never,
}));

vi.mock(import("~/state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      page: () => "page",
      pageRevisions: () => "revisions",
      pageRevisionDiff: ({ input }: { input: { fromRevision: number } }) =>
        `diff:${input.fromRevision}`,
      restorePageRevision: { permissionAtom: () => Atom.make(true) },
    } as never,
  };
});

vi.mock(import("@t2code/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  executeAtomQuery: (() =>
    Promise.resolve({
      _tag: "Success",
      value: { mutationAdmission: { epoch: "epoch" } },
    })) as never,
  runAtomCommand: ((_registry: unknown, _command: unknown, input: unknown) =>
    mocks.command(input)) as never,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useThreadShell: (() => null) as never,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: (() => new Map()) as never,
}));

vi.mock(import("~/components/ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: mocks.toast } as never };
});

import { SpacePageHistoryHost } from "./SpacePageHistoryDialog";
import { openSpacePageHistory, spacePageHistoryAtom } from "./historyState";

const environmentId = EnvironmentId.make("env");
const pageId = SpacePageId.make("page");
const createdAt = "2026-10-26T00:00:00.000Z";

const paragraph = (id: string, text: string): SpaceBlock => ({
  id: SpaceBlockId.make(id),
  parentId: null,
  order: id,
  type: "paragraph",
  version: 1,
  content: { runs: [{ text, marks: [] }] },
});

const entry = (revision: number, actor: unknown, blockCount: number) => ({
  revision,
  createdAt,
  actor,
  blockIds: [],
  blockCount,
});

async function setup(options: { features?: Record<string, true> } = {}) {
  mocks.features = options.features ?? { pageHistory: true, revisionActors: true };
  mocks.saved = true;
  mocks.command.mockReset();
  mocks.toast.mockReset();
  mocks.queries = {
    revisions: {
      pageId,
      revision: 5,
      entries: [
        entry(5, { kind: "user" }, 1),
        entry(4, { kind: "agent", label: "Claude" }, 2),
        entry(2, null, 1),
      ],
    },
    "diff:4": {
      status: "ready",
      pageId,
      fromRevision: 4,
      toRevision: 5,
      total: 2,
      truncated: false,
      changes: [
        {
          blockId: "b1",
          change: "changed",
          before: paragraph("b1", "Old text"),
          after: paragraph("b1", "New text"),
        },
        { blockId: "b2", change: "added", before: null, after: paragraph("b2", "Fresh block") },
      ],
    },
  };
  appAtomRegistry.set(spacePageHistoryAtom, null);
  const screen = await render(
    <AppAtomRegistryProvider>
      <SpacePageHistoryHost />
    </AppAtomRegistryProvider>,
    { router: "/" },
  );
  await act(() => openSpacePageHistory({ environmentId, pageId }));
  return screen;
}

const saved = (skipped: number) => ({
  _tag: "Success" as const,
  value: { status: "saved", pageId, revision: 6, restored: 2, skipped },
});

describe("SpacePageHistoryDialog", () => {
  it("lists the versions with who saved them and disables the ones that can't come back", async () => {
    await using _screen = await setup();
    const list = browserPage.getByRole("list", { name: "Versions" });
    await expect.element(list).toBeVisible();
    const text = () => list.element().textContent ?? "";
    expect(text()).toContain("Current version");
    expect(text()).toContain("by you");
    expect(text()).toContain("by Claude");
    expect(text()).toContain("2 blocks changed");
    expect(text()).toContain("1 block changed");
    const rows = list.element().querySelectorAll("button");
    expect([...rows].map((row) => row.disabled)).toEqual([false, false, true]);
  });

  it("shows what changed since the picked version and restores it against the previewed revision", async () => {
    await using _screen = await setup();
    mocks.command.mockResolvedValue(saved(1));
    await expect
      .element(browserPage.getByText("1 changed, 1 added, 0 removed since then"))
      .toBeVisible();
    await expect
      .element(browserPage.getByRole("region", { name: "In this version" }).getByText("Old text"))
      .toBeVisible();
    await expect
      .element(browserPage.getByRole("region", { name: "Added since" }).getByText("Fresh block"))
      .toBeVisible();
    await browserPage.getByRole("button", { name: "Restore this version" }).click();
    await vi.waitFor(() => expect(mocks.command).toHaveBeenCalledTimes(1));
    expect(mocks.command.mock.calls[0]?.[0]).toMatchObject({
      environmentId,
      input: { pageId, revision: 4, expectedRevision: 5, receiptEpoch: "epoch" },
    });
    await vi.waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith({
        type: "success",
        title: "Version restored",
        description: "1 block couldn't come back",
      }),
    );
    expect(appAtomRegistry.get(spacePageHistoryAtom)).toBeNull();
  });

  it("says the page changed when the revision moved on, and keeps the dialog open", async () => {
    await using _screen = await setup();
    mocks.command.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new SpaceCursorStaleError({ revision: 6 })),
    });
    await browserPage.getByRole("button", { name: "Restore this version" }).click();
    await expect
      .element(browserPage.getByText("The page changed. Open the version again."))
      .toBeVisible();
    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(appAtomRegistry.get(spacePageHistoryAtom)).not.toBeNull();
  });

  it("does not restore while the latest edits could not be saved", async () => {
    await using _screen = await setup();
    mocks.saved = false;
    await browserPage.getByRole("button", { name: "Restore this version" }).click();
    await expect
      .element(browserPage.getByText("Your latest edits are not saved yet. Try again in a moment."))
      .toBeVisible();
    expect(mocks.command).not.toHaveBeenCalled();
  });

  it("offers no restore on the current version", async () => {
    await using _screen = await setup();
    await browserPage.getByRole("button", { name: /Current version/ }).click();
    await expect
      .element(browserPage.getByText("This is the version you are looking at now."))
      .toBeVisible();
    await expect
      .element(browserPage.getByRole("button", { name: "Restore this version" }))
      .not.toBeInTheDocument();
  });

  it("shows no versions on a server without page history", async () => {
    await using _screen = await setup({ features: {} });
    await expect
      .element(browserPage.getByText("No earlier versions are kept for this page."))
      .toBeVisible();
    await expect
      .element(browserPage.getByRole("list", { name: "Versions" }))
      .not.toBeInTheDocument();
  });
});
