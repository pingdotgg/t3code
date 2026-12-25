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
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  features: {} as Record<string, true>,
  queries: {} as Record<string, unknown>,
  requested: [] as string[],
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
  useEnvironmentQueryData: ((atom: string | null) =>
    atom === null ? null : (mocks.queries[atom] ?? null)) as never,
}));

vi.mock(import("~/state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      page: () => "page",
      pageRevisions: () => "revisions",
      pageRevisionDiff: ({ input }: { input: { fromRevision: number; toRevision: number } }) => {
        const key = `diff:${input.fromRevision}:${input.toRevision}`;
        mocks.requested.push(key);
        return key;
      },
      restorePageRevision: { permissionAtom: () => Atom.make(true) },
    } as never,
  };
});

vi.mock(import("@t2code/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  executeAtomQuery: ((_registry: unknown, atom: string) =>
    Promise.resolve({
      _tag: "Success",
      value:
        atom === "revisions" ? mocks.queries.revisions : { mutationAdmission: { epoch: "epoch" } },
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

import { SpaceAgentReviewButton } from "./SpaceAgentReviewButton";
import { SpaceAgentReviewHost } from "./SpaceAgentReviewDialog";
import { openSpaceAgentReview, spaceAgentReviewAtom } from "./reviewState";

const environmentId = EnvironmentId.make("env");
const pageId = SpacePageId.make("page");
const createdAt = "2026-10-26T00:00:00.000Z";
const ALL_FLAGS = { pageHistory: true, revisionActors: true, agentReview: true } as const;

const paragraph = (id: string, text: string, parentId: string | null = null): SpaceBlock => ({
  id: SpaceBlockId.make(id),
  parentId: parentId === null ? null : SpaceBlockId.make(parentId),
  order: id,
  type: "paragraph",
  version: 1,
  content: { runs: [{ text, marks: [] }] },
});

const entry = (revision: number, actor: unknown) => ({
  revision,
  createdAt,
  actor,
  blockIds: [],
  blockCount: 1,
});

const agent = { kind: "agent", label: "Claude", threadId: "thread-1" };
const user = { kind: "user" };

const ready = (fromRevision: number, toRevision: number, changes: readonly unknown[]) => ({
  status: "ready",
  pageId,
  fromRevision,
  toRevision,
  total: changes.length,
  truncated: false,
  changes,
});

const revisionsAt = (revision: number, newer: readonly unknown[]) => ({
  pageId,
  revision,
  entries: [...newer, entry(5, agent), entry(4, agent), entry(3, user)],
});

function seed(options: { current: number }) {
  mocks.queries = {
    revisions: revisionsAt(options.current, options.current > 5 ? [entry(6, user)] : []),
    "diff:3:5": ready(3, 5, [
      {
        blockId: "b1",
        change: "changed",
        before: paragraph("b1", "Old text"),
        after: paragraph("b1", "Agent text"),
      },
      { blockId: "b2", change: "added", before: null, after: paragraph("b2", "Fresh block") },
      {
        blockId: "b3",
        change: "added",
        before: null,
        after: paragraph("b3", "Child text", "b2"),
      },
      { blockId: "b4", change: "removed", before: paragraph("b4", "Gone block"), after: null },
    ]),
    "diff:5:6": laterDiff(5, 6),
    "diff:5:7": laterDiff(5, 7),
  };
}

function laterDiff(fromRevision: number, toRevision: number) {
  return ready(fromRevision, toRevision, [
    {
      blockId: "b1",
      change: "changed",
      before: paragraph("b1", "Agent text"),
      after: paragraph("b1", "My later text"),
    },
  ]);
}

async function setup(
  options: {
    features?: Record<string, true>;
    current?: number;
    open?: boolean;
    revisions?: unknown;
  } = {},
) {
  mocks.features = options.features ?? ALL_FLAGS;
  mocks.saved = true;
  mocks.requested = [];
  mocks.command.mockReset();
  mocks.toast.mockReset();
  window.localStorage.removeItem("t2:spaces:agent-review");
  seed({ current: options.current ?? 6 });
  if (options.revisions !== undefined) mocks.queries.revisions = options.revisions;
  appAtomRegistry.set(spaceAgentReviewAtom, null);
  const screen = await render(
    <AppAtomRegistryProvider>
      <SpaceAgentReviewButton environmentId={environmentId} pageId={pageId} />
      <SpaceAgentReviewHost />
    </AppAtomRegistryProvider>,
    { router: "/" },
  );
  if (options.open !== false) await act(() => openSpaceAgentReview({ environmentId, pageId }));
  return screen;
}

const changes = () => browserPage.getByRole("list", { name: "Changes" });
const row = (text: string) => changes().getByRole("listitem").filter({ hasText: text });
const action = (text: string, name: string) => row(text).getByRole("button", { name, exact: true });

const saved = (revision: number, restored: number, skipped = 0) => ({
  _tag: "Success" as const,
  value: { status: "saved", pageId, revision, restored, skipped },
});

describe("SpaceAgentReviewDialog", () => {
  it("lists the newest agent run's changes with their kinds and states", async () => {
    await using _screen = await setup();
    await expect.element(changes()).toBeVisible();
    const text = (label: string) => row(label).element().textContent ?? "";
    expect(text("Agent text")).toContain("Changed");
    expect(text("Agent text")).toContain("Edited since");
    expect(text("Fresh block")).toContain("Added");
    expect(text("Gone block")).toContain("Removed");
    await expect.element(browserPage.getByText(/By Claude/)).toBeVisible();
    await expect.element(action("Fresh block", "Reject")).toBeVisible();
    await expect.element(action("Agent text", "Reject")).not.toBeInTheDocument();
    await expect.element(action("Agent text", "Keep")).not.toBeInTheDocument();
  });

  it("rejects a block with its pending children, then undoes that reject", async () => {
    await using _screen = await setup();
    mocks.command.mockImplementation(() => {
      mocks.queries.revisions = revisionsAt(7, [entry(7, user), entry(6, user)]);
      return Promise.resolve(saved(7, 2));
    });
    await action("Fresh block", "Reject").click();
    await vi.waitFor(() => expect(mocks.command).toHaveBeenCalledTimes(1));
    expect(mocks.command.mock.calls[0]?.[0]).toMatchObject({
      environmentId,
      input: {
        pageId,
        revision: 3,
        throughRevision: 5,
        expectedRevision: 6,
        blockIds: ["b2", "b3"],
        receiptEpoch: "epoch",
      },
    });
    await vi.waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "success", title: "2 changes rejected" }),
      ),
    );
    await expect.element(row("Fresh block").getByText("Rejected")).toBeVisible();

    await action("Fresh block", "Undo").click();
    await vi.waitFor(() => expect(mocks.command).toHaveBeenCalledTimes(2));
    const undo = mocks.command.mock.calls[1]?.[0] as { input: Record<string, unknown> };
    expect(undo.input).toMatchObject({ revision: 6, throughRevision: 7, expectedRevision: 7 });
    expect(undo.input.blockIds).toBeUndefined();
  });

  it("remembers a kept block on this device", async () => {
    await using _screen = await setup();
    await action("Gone block", "Keep").click();
    await expect.element(row("Gone block").getByText("Kept")).toBeVisible();
    expect(mocks.command).not.toHaveBeenCalled();

    await act(() => appAtomRegistry.set(spaceAgentReviewAtom, null));
    await act(() => openSpaceAgentReview({ environmentId, pageId }));
    await expect.element(row("Gone block").getByText("Kept")).toBeVisible();
    await action("Gone block", "Undo").click();
    await expect.element(action("Gone block", "Keep")).toBeVisible();
  });

  it("hides the header button once everything pending is kept", async () => {
    await using _screen = await setup({ open: false });
    const header = browserPage.getByRole("button", { name: "Review changes", exact: true });
    await header.click();
    await expect.element(changes()).toBeVisible();
    await browserPage.getByRole("button", { name: "Keep all" }).click();
    await expect
      .element(browserPage.getByRole("button", { name: "Keep all" }))
      .not.toBeInTheDocument();
    await act(() => appAtomRegistry.set(spaceAgentReviewAtom, null));
    await expect.element(header).not.toBeInTheDocument();
  });

  it("finishes a run whose only change is a moved block", async () => {
    await using _screen = await setup({ open: false });
    mocks.queries["diff:3:5"] = ready(3, 5, [
      {
        blockId: "b1",
        change: "moved",
        before: paragraph("b1", "Same"),
        after: paragraph("b1", "Same"),
      },
    ]);
    const header = browserPage.getByRole("button", { name: "Review changes", exact: true });
    await header.click();
    await expect.element(changes()).toBeVisible();
    await act(() => appAtomRegistry.set(spaceAgentReviewAtom, null));
    await expect.element(header).not.toBeInTheDocument();
  });

  it("does not ask for the later comparison when the run is the newest save", async () => {
    await using _screen = await setup({ current: 5 });
    await expect.element(changes()).toBeVisible();
    expect(new Set(mocks.requested)).toEqual(new Set(["diff:3:5"]));
    await expect.element(row("Agent text").getByText("Edited since")).not.toBeInTheDocument();
    await expect.element(action("Agent text", "Reject")).toBeVisible();
  });

  it("offers no review for an agent run that only changed the title or icon", async () => {
    await using _screen = await setup({
      open: false,
      revisions: {
        pageId,
        revision: 6,
        entries: [
          entry(6, user),
          { ...entry(5, agent), blockCount: 0 },
          { ...entry(4, agent), blockCount: 0 },
          entry(3, user),
        ],
      },
    });
    await expect
      .element(browserPage.getByRole("button", { name: "Review changes", exact: true }))
      .not.toBeInTheDocument();
  });

  it("shows no review without the agentReview flag", async () => {
    await using _screen = await setup({ features: { pageHistory: true, revisionActors: true } });
    await expect
      .element(browserPage.getByText("No agent changes to review on this page."))
      .toBeVisible();
    await expect
      .element(browserPage.getByRole("button", { name: "Review changes", exact: true }))
      .not.toBeInTheDocument();
  });

  it("says the page changed when the revision moved on, and keeps the dialog open", async () => {
    await using _screen = await setup();
    mocks.command.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new SpaceCursorStaleError({ revision: 7 })),
    });
    await action("Fresh block", "Reject").click();
    await expect
      .element(browserPage.getByText("The page changed. Review the changes again."))
      .toBeVisible();
    expect(appAtomRegistry.get(spaceAgentReviewAtom)).not.toBeNull();
    await expect.element(action("Fresh block", "Reject")).toBeVisible();
  });

  it("does not reject while the latest edits could not be saved", async () => {
    await using _screen = await setup();
    mocks.saved = false;
    await action("Fresh block", "Reject").click();
    await expect
      .element(browserPage.getByText("Your latest edits are not saved yet. Try again in a moment."))
      .toBeVisible();
    expect(mocks.command).not.toHaveBeenCalled();
  });
});
