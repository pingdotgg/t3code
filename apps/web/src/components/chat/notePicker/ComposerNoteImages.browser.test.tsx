import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AssetAttachmentNotFoundError,
  IssueOperationError,
  IssueTrackerKind,
  WS_METHODS,
  type AssetCreateUrlInput,
  type IssueDetail,
  type IssueRef,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { addComposerDraftNoteContexts, DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import type { NoteChipRef } from "~/lib/noteContext";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  type FakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../../test/render";
import { ComposerNoteImageTile } from "../ComposerAttachmentStrip";

vi.mock(
  "../../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const note: NoteChipRef = {
  environmentId: ENVIRONMENT_ID,
  projectId: PROJECT_ID,
  tracker: "notes",
  host: "notes",
  scope: "local",
  key: "checklist",
  title: "Review the checklist",
};
const otherNote = { ...note, key: "style-guide", title: "Review the style guide" };
const screenshot = { name: "zebra.png", mimeType: "image/png", sizeBytes: 64 };
const diagram = { name: "architecture.png", mimeType: "image/png", sizeBytes: 128 };
const pdf = { name: "checklist.pdf", mimeType: "application/pdf", sizeBytes: 1 };
const issueRef: IssueRef = {
  projectId: PROJECT_ID,
  tracker: IssueTrackerKind.make("notes"),
  host: "notes",
  scope: "local",
  key: "checklist",
};
const at = "2026-01-01T00:00:00.000Z";
const detail: IssueDetail = {
  ...issueRef,
  host: "notes",
  displayKey: "checklist",
  title: "Tighten the release checklist",
  url: "https://example.test/notes/checklist",
  repository: "acme/widgets",
  body: "Verify the rollback steps.",
  state: { category: "closed", name: "Done", closeReason: "completed" },
  createdAt: at,
  updatedAt: at,
  closedAt: at,
  author: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectTitle: "Widgets",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: false,
    labels: false,
    assignees: false,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: false,
    search: false,
    attachments: true,
  },
  viewerPermissions: {
    setState: true,
    comment: false,
    edit: true,
    labels: false,
    assignees: false,
  },
  states: [],
  viewer: null,
  attachments: [screenshot, pdf, diagram],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

function installDraft(notes: ReadonlyArray<NoteChipRef> = [note], supportsIssues = true) {
  appAtomRegistry.reset();
  const capabilityFixture = {
    ...threadWithHistory("composer-note-capabilities", 0),
    olderSettled: true as const,
    issues: [
      {
        ...issueRef,
        host: "notes",
        title: note.title,
        url: detail.url,
        displayKey: "checklist",
        source: "manual" as const,
        linkedAt: at,
      },
    ],
  };
  const environment = installFakeEnvironment(supportsIssues ? [capabilityFixture] : []);
  const draft = DraftId.make("composer-note-images");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draft);
  addComposerDraftNoteContexts(draft, notes);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: at,
  });
  return {
    draft,
    supportsIssues,
    router: getRouter(createMemoryHistory({ initialEntries: [`/draft/${draft}`] })),
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearDraftThread(draft);
      appAtomRegistry.reset();
      environment[Symbol.dispose]();
    },
  };
}

async function mountDraft(scenario: ReturnType<typeof installDraft>) {
  await page.viewport(1400, 900);
  await scenario.router.load();
  await using stack = new AsyncDisposableStack();
  // AppRoot owns the application router.
  const screen = stack.use(await render(<AppRoot router={scenario.router} />, { router: false }));
  await vi.waitFor(() => {
    const config = appAtomRegistry
      .get(environmentPresentations.serverConfigsAtom)
      .get(ENVIRONMENT_ID);
    expect(config?.environment.capabilities.issues, "The fake server must publish its config").toBe(
      scenario.supportsIssues,
    );
  });
  await expect
    .element(screen.getByRole("group", { name: "Note, Review the checklist" }))
    .toBeVisible();
  return stack.move();
}

const row = page.getByTestId("composer-attachment-media");
const tile = (name: string) => row.getByRole("group", { name, exact: true });
const imageUrl = "/favicon-32x32.png";
const chip = (title = note.title) =>
  page.getByRole("group", { name: `Note, ${title}`, exact: true });

async function openPreview() {
  const action = page.getByRole("link", { name: "Open note", exact: true });
  await expect.element(action).toBeVisible();
  const preview = action.element().closest('[data-slot="preview-card-popup"]');
  if (!preview) throw new Error("Open note was outside of the preview");
  return page.elementLocator(preview);
}

function answerAssetUrlsForNotes(url = imageUrl) {
  return answerRpc(WS_METHODS.assetsCreateUrl, ({ resource }: AssetCreateUrlInput) =>
    resource._tag === "issue-attachment"
      ? Effect.succeed({ relativeUrl: url, expiresAt: 4_102_444_800_000 })
      : Effect.never,
  );
}

async function hoverChip() {
  await userEvent.hover(chip());
  await act(() => vi.advanceTimersByTimeAsync(350));
}

async function expectBadgeTooltip(badge: Locator, title: string) {
  using _timers = fakeTimers();
  await userEvent.hover(badge);
  await act(() => vi.advanceTimersByTimeAsync(700));
  expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(title);
}

it("renders every note image in a note-only draft in order, with a badge and no remove button", async () => {
  using scenario = installDraft([note, note]);
  const readDetail = vi.fn((_: IssueRef) => Effect.succeed(detail));
  using _detail = answerRpc(WS_METHODS.issuesDetail, readDetail);
  const assets = vi.fn(({ resource }: AssetCreateUrlInput) =>
    resource._tag === "issue-attachment"
      ? Effect.succeed({ relativeUrl: imageUrl, expiresAt: 4_102_444_800_000 })
      : Effect.never,
  );
  using _assets = answerRpc(WS_METHODS.assetsCreateUrl, assets);
  await using _screen = await mountDraft(scenario);

  await expect.element(tile("zebra.png")).toBeVisible();
  await expect.element(tile("architecture.png")).toBeVisible();
  expect(
    row
      .getByRole("group")
      .elements()
      .map((element) => element.getAttribute("aria-label")),
  ).toEqual(["zebra.png", "architecture.png"]);
  expect(tile("checklist.pdf").elements()).toHaveLength(0);
  expect(row.getByRole("button").elements()).toHaveLength(0);
  for (const name of ["zebra.png", "architecture.png"]) {
    const badge = tile(name).getByRole("img", { name: "Note", exact: true });
    await expect.element(badge).toBeVisible();
    await expectBadgeTooltip(badge, "Review the checklist");
    expect(badge.element().querySelector(".lucide-notebook-pen")).not.toBeNull();
    await vi.waitFor(() =>
      expect(tile(name).element().querySelector("img")?.naturalWidth).toBe(32),
    );
    expect(assets).toHaveBeenCalledWith({
      resource: { ...issueRef, _tag: "issue-attachment", name },
    });
  }
  expect(readDetail.mock.calls).toEqual([[issueRef]]);

  using _timers = fakeTimers();
  await hoverChip();
  const popup = await openPreview();
  await expect
    .element(popup.getByText("Tighten the release checklist", { exact: true }))
    .toBeVisible();
  await expect.element(popup.getByText("Done", { exact: true })).toBeVisible();
  await expect.element(popup.getByText("acme/widgets", { exact: true })).toBeVisible();
  await expect
    .element(popup.getByText("Verify the rollback steps.", { exact: true }))
    .toBeVisible();
  for (const name of ["zebra.png", "architecture.png"]) {
    const thumbnail = popup.getByRole("img", { name, exact: true });
    await expect.element(thumbnail).toBeVisible();
    await vi.waitFor(() => expect(thumbnail.element().querySelector("img")?.naturalWidth).toBe(32));
  }
});

it("removes only the removed chip's tiles when two notes use the same filename", async () => {
  using scenario = installDraft([note, otherNote]);
  using _detail = answerRpc(WS_METHODS.issuesDetail, ({ key }: IssueRef) =>
    Effect.succeed(key === "style-guide" ? { ...detail, key, attachments: [screenshot] } : detail),
  );
  using _assets = answerAssetUrlsForNotes();
  await using _screen = await mountDraft(scenario);

  await expect.element(tile("zebra.png")).toHaveLength(2);
  await expect.element(tile("architecture.png")).toBeVisible();
  await act(() => useComposerDraftStore.getState().setNoteContexts(scenario.draft, [otherNote]));
  expect(chip().elements()).toHaveLength(0);
  expect(tile("architecture.png").elements()).toHaveLength(0);
  const badge = tile("zebra.png").getByRole("img", { name: "Note" });
  await expect.element(badge).toBeVisible();
  await expectBadgeTooltip(badge, "Review the style guide");
});

it("keeps the media row hidden until the detail arrives and updates the open preview", async () => {
  using scenario = installDraft();
  const requested = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<IssueDetail>();
  using _detail = answerRpc(WS_METHODS.issuesDetail, () => {
    requested.resolve();
    return Effect.promise(() => reply.promise);
  });
  using _assets = answerAssetUrlsForNotes();
  await using _screen = await mountDraft(scenario);

  await requested.promise;
  expect(tile("zebra.png").elements()).toHaveLength(0);
  await expect.element(row).not.toBeVisible();
  using _timers = fakeTimers();
  await hoverChip();
  const popup = await openPreview();
  expect(popup.element().textContent).toBe("Review the checklistOpen note");

  await act(() => reply.resolve(detail));
  await expect.element(tile("zebra.png")).toBeVisible();
  await expect.element(tile("architecture.png")).toBeVisible();
  const updated = await openPreview();
  await expect
    .element(updated.getByText("Tighten the release checklist", { exact: true }))
    .toBeVisible();
});

it("ignores an out-of-order detail response for a chip removed while it was loading", async () => {
  using scenario = installDraft([note, otherNote]);
  const requested = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<IssueDetail>();
  using _detail = answerRpc(WS_METHODS.issuesDetail, ({ key }: IssueRef) => {
    if (key === "style-guide") return Effect.succeed({ ...detail, key, attachments: [screenshot] });
    requested.resolve();
    return Effect.promise(() => pending.promise);
  });
  using _assets = answerAssetUrlsForNotes();
  await using _screen = await mountDraft(scenario);

  await requested.promise;
  await expect.element(tile("zebra.png")).toBeVisible();
  await act(() => useComposerDraftStore.getState().setNoteContexts(scenario.draft, [otherNote]));
  await act(() => pending.resolve(detail));
  expect(tile("architecture.png").elements()).toHaveLength(0);
  expect(tile("zebra.png").elements()).toHaveLength(1);
  expect(chip().elements()).toHaveLength(0);
});

it.each([
  { name: "empty", attachments: [] },
  { name: "omitted", attachments: undefined },
  { name: "PDF only", attachments: [pdf] },
])("leaves no media row for $name attachments", async ({ attachments }) => {
  using scenario = installDraft();
  const answered = Promise.withResolvers<void>();
  using _detail = answerRpc(WS_METHODS.issuesDetail, () =>
    Effect.sync(() => {
      answered.resolve();
      return { ...detail, attachments };
    }),
  );
  await using _screen = await mountDraft(scenario);

  await act(() => answered.promise);
  await expect.element(chip()).toBeVisible();
  await expect.element(row).not.toBeVisible();
  expect(tile("checklist.pdf").elements()).toHaveLength(0);
});

it.each(["unsupported", "failed"] as const)(
  "keeps the chip and its title-only preview when note details are %s",
  async (status) => {
    using scenario = installDraft([note], status !== "unsupported");
    const rejected = Promise.withResolvers<void>();
    const readDetail = vi.fn(() =>
      Effect.sync(() => rejected.resolve()).pipe(
        Effect.andThen(
          Effect.fail(new IssueOperationError({ operation: "detail", detail: "Missing note" })),
        ),
      ),
    );
    using _detail = answerRpc(WS_METHODS.issuesDetail, readDetail);
    await using _screen = await mountDraft(scenario);

    if (status === "failed") await act(() => rejected.promise);
    await expect.element(chip()).toBeVisible();
    await expect.element(row).not.toBeVisible();
    using _timers = fakeTimers();
    await hoverChip();
    const popup = await openPreview();
    expect(popup.element().textContent).toBe("Review the checklistOpen note");
    expect(readDetail).toHaveBeenCalledTimes(status === "failed" ? 1 : 0);
  },
);

it("keeps a named placeholder tile and badge when the asset URL cannot be issued", async () => {
  using scenario = installDraft();
  using _detail = answerRpc(WS_METHODS.issuesDetail, () =>
    Effect.succeed({ ...detail, attachments: [screenshot] }),
  );
  const rejected = Promise.withResolvers<void>();
  using _assets = answerRpc(WS_METHODS.assetsCreateUrl, ({ resource }: AssetCreateUrlInput) =>
    resource._tag === "issue-attachment"
      ? Effect.sync(() => rejected.resolve()).pipe(
          Effect.andThen(Effect.fail(new AssetAttachmentNotFoundError({ resource }))),
        )
      : Effect.never,
  );
  await using _screen = await mountDraft(scenario);
  await act(() => rejected.promise);

  const imageTile = tile("zebra.png");
  await expect.element(imageTile.getByRole("img", { name: "Image attachment" })).toBeVisible();
  const badge = imageTile.getByRole("img", { name: "Note", exact: true });
  await expect.element(badge).toBeVisible();
  await expectBadgeTooltip(badge, "Review the checklist");
  expect(imageTile.element().querySelector("img")).toBeNull();
});

it("keeps a named placeholder tile and badge after the browser cannot decode the image", async () => {
  await using screen = await render(
    <ComposerNoteImageTile name="zebra.png" src={null} noteTitle="Review the checklist" />,
  );
  const imageTile = screen.getByRole("group", { name: "zebra.png", exact: true });
  const placeholder = imageTile.getByRole("img", { name: "Image attachment", exact: true });
  await expect.element(placeholder).toBeVisible();

  const imageError = Promise.withResolvers<void>();
  const events = new AbortController();
  using _events = { [Symbol.dispose]: () => events.abort() };
  imageTile.element().addEventListener("error", () => imageError.resolve(), {
    capture: true,
    signal: events.signal,
  });
  await screen.rerender(
    <ComposerNoteImageTile
      name="zebra.png"
      src="/manifest.webmanifest"
      noteTitle="Review the checklist"
    />,
  );
  await act(() => imageError.promise);

  await expect.element(placeholder).toBeVisible();
  const badge = imageTile.getByRole("img", { name: "Note", exact: true });
  await expect.element(badge).toBeVisible();
  await expectBadgeTooltip(badge, "Review the checklist");
  expect(imageTile.element().querySelector("img")).toBeNull();
});
