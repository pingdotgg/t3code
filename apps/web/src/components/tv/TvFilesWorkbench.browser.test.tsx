import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  ProjectWriteFileConflictError,
  type ProjectListEntriesInput,
  type ProjectListEntriesResult,
  type ReviewDiffPreviewInput,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import "~/index.css";
import { TvFilesWorkbench } from "./TvFilesWorkbench";
import { TvShell } from "./TvShell";
import {
  expectDarkTvPopup,
  expectInside,
  tvTestId,
  tvTestLightTheme,
  tvTestProjects,
  tvTestThread,
  tvTestViewport,
} from "./tvTestFixtures";

const fake = vi.hoisted(() => ({
  writable: false,
  writeFile: vi.fn(),
  readFile: vi.fn(),
  listEntries: vi.fn(),
  diffPatch: vi.fn<() => string>(),
  stagedAction: vi.fn(),
}));
const project = tvTestProjects[0]!;
const checkoutPath = "/repo/matetv-worktrees/feature";
const shell = { ...tvTestThread(), worktreePath: checkoutPath };
const thread = scopeThreadRef(tvTestId, shell.id);
const changedFile = { path: "src/feature.ts", insertions: 1, deletions: 1 };
const status = {
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/workbench",
  hasWorkingTreeChanges: true,
  workingTree: { ...changedFile, rootPath: checkoutPath, files: [changedFile] },
  hasUpstream: true,
  aheadCount: 2,
  behindCount: 0,
  pr: null,
} satisfies VcsStatusResult;
const patch = [
  "diff --git a/src/feature.ts b/src/feature.ts",
  "--- a/src/feature.ts",
  "+++ b/src/feature.ts",
  "@@ -1 +1 @@",
  "-export const feature = 'old';",
  "+export const feature = 'tv';",
  "",
].join("\n");
const originalSource = "export const feature = 'tv';\n";

vi.mock("../ThreadRouteView", () => ({ useOpenThreadFamily: () => {} }));
vi.mock("./TvTaskAlerts", () => ({
  useTvTaskAlerts: () => ({ alerts: [] }),
  TvTaskAlertLayer: () => null,
}));
vi.mock("~/state/entities", async (original) => ({
  ...(await original<typeof import("~/state/entities")>()),
  useQuietThreadShell: () => shell,
  useProject: () => project,
  useThreadStatus: () => "loaded",
}));
vi.mock("~/state/environments", async (original) => ({
  ...(await original<typeof import("~/state/environments")>()),
  useEnvironments: () => ({ environments: [] }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: (_id: unknown, scope: string) =>
    scope === AuthFilesystemReadScope || scope === AuthOrchestrationOperateScope,
}));
vi.mock("~/state/projects", async (original) => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const actual = await original<typeof import("~/state/projects")>();
  const list = Atom.family((key: string) =>
    Atom.make(() =>
      AsyncResult.success(
        fake.listEntries(JSON.parse(key) as ProjectListEntriesInput) as ProjectListEntriesResult,
      ),
    ).pipe(Atom.setIdleTTL(300_000)),
  );
  const entries = {
    listEntries: ({ input }: { input: ProjectListEntriesInput }) => list(JSON.stringify(input)),
    searchEntries: () =>
      Atom.make(
        AsyncResult.success({
          entries: [{ path: changedFile.path, kind: "file" }],
          truncated: false,
        }),
      ),
  };
  return {
    ...actual,
    tvWorkbenchEntries: entries,
    projectEnvironment: {
      ...actual.projectEnvironment,
      ...entries,
      readFile: (target: { input: { relativePath: string } }) => {
        return Atom.make(() => {
          const contents =
            (fake.readFile(target) as string | undefined) ??
            (target.input.relativePath === changedFile.path ? originalSource : "# Mate TV\n");
          return AsyncResult.success({
            contents,
            truncated: false,
            byteLength: contents.length,
            sha256: fake.readFile.getMockImplementation() ? "b".repeat(64) : "a".repeat(64),
            relativePath: target.input.relativePath,
          });
        });
      },
      writeFile: { permissionAtom: () => Atom.make(fake.writable) },
    },
  };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => fake.writeFile }));
vi.mock("~/state/use-orchestration-command", () => ({ useOrchestrationCommand: () => vi.fn() }));
vi.mock("~/state/vcs", async (original) => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const actual = await original<typeof import("~/state/vcs")>();
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: () => Atom.make(AsyncResult.success(status)),
      listRefs: () =>
        Atom.make(
          AsyncResult.success({
            refs: [
              {
                name: "feature/workbench",
                current: true,
                isDefault: false,
                worktreePath: checkoutPath,
              },
              { name: "another-branch", current: false, isDefault: false, worktreePath: null },
            ],
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 2,
          }),
        ),
      switchRef: { permissionAtom: () => Atom.make(true) },
    },
  };
});
vi.mock("~/state/review", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    reviewEnvironment: {
      diffPreview: ({ input }: { input: ReviewDiffPreviewInput }) =>
        Atom.make(
          AsyncResult.success({
            sources: [
              {
                kind: "working-tree",
                diff: input.file ? fake.diffPatch() : "",
                diffHash: "tv-patch",
                truncated: false,
                files: [
                  {
                    path: changedFile.path,
                    previousPath: null,
                    additions: 1,
                    deletions: 1,
                    changeType: "change",
                  },
                ],
              },
            ],
          }),
        ),
      branchCommits: () =>
        Atom.make(
          AsyncResult.success({
            commits: [
              {
                sha: "8f48bc0a",
                subject: "Add the TV workbench",
                committedAt: "2026-11-30T06:00:00Z",
              },
            ],
          }),
        ),
    },
  };
});
vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ isAllowed: true, run: fake.stagedAction }),
  useVcsPullAction: () => ({ isAllowed: true }),
  useSourceControlActionRunning: () => false,
}));

function setup(writable = false) {
  fake.writable = writable;
  fake.readFile.mockReset();
  fake.diffPatch.mockReset().mockReturnValue(patch);
  fake.listEntries.mockReset().mockImplementation((input: ProjectListEntriesInput) => ({
    entries:
      input.directoryPath === "src"
        ? [{ path: changedFile.path, kind: "file" }]
        : [
            { path: "src", kind: "directory" },
            { path: "README.md", kind: "file" },
          ],
    truncated: false,
  }));
  fake.writeFile.mockReset().mockResolvedValue({ _tag: "Success" });
  fake.stagedAction
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { commit: { status: "created" }, pr: {} } });
  const storageKey = "t3.tv.display.v1";
  const stored = localStorage.getItem(storageKey);
  const prompt = readComposerDraftPrompt(thread) ?? "";
  localStorage.removeItem(storageKey);
  useComposerDraftStore.getState().setPrompt(thread, "");
  return {
    [Symbol.dispose]() {
      if (stored === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, stored);
      useComposerDraftStore.getState().setPrompt(thread, prompt);
    },
  };
}

function workbench(registry: AtomRegistry.AtomRegistry) {
  return (
    <RegistryContext value={registry}>
      <TvShell>
        <TvFilesWorkbench thread={thread} projectId={project.id} />
      </TvShell>
    </RegistryContext>
  );
}

function testRegistry() {
  const registry = AtomRegistry.make();
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

it("keeps the three persistent layouts and real dark code and diff surfaces inside a 720p TV", async () => {
  using _settings = setup();
  await using _viewport = await tvTestViewport();
  using _light = tvTestLightTheme();
  using atoms = testRegistry();
  await using screen = await render(workbench(atoms.registry), { router: "/tv/files" });
  await screen.getByRole("button", { name: "src", exact: true }).click();
  await screen.getByRole("button", { name: "feature.ts", exact: true }).click();
  const code = screen.container.querySelector("[data-workbench-code]")!;
  expect(getComputedStyle(code).backgroundColor).toBe("rgb(14, 10, 28)");
  await vi.waitFor(
    () => {
      const root = code.querySelector("diffs-container")?.shadowRoot;
      const pre = root?.querySelector("pre");
      expect(pre?.textContent).toContain("export const feature");
      expect(fake.readFile).toHaveBeenCalledWith({
        environmentId: tvTestId,
        input: { cwd: checkoutPath, relativePath: changedFile.path, includeSha256: true },
      });
      expect(root?.querySelector("[data-theme-css]")?.textContent).toContain("color-scheme: dark");
      expect(pre?.querySelector("[data-line] span[style]")).toBeTruthy();
      const host = root?.host;
      expect(host && getComputedStyle(host).backgroundColor).toBe("rgb(14, 10, 28)");
    },
    { timeout: 5_000 },
  );
  await screen.getByRole("button", { name: "README.md", exact: true }).click();
  const tabs = screen.getByRole("group", { name: "Open files" });
  await expect.element(tabs.getByRole("button", { name: "feature.ts" })).toBeVisible();
  await expect
    .element(tabs.getByRole("button", { name: "README.md", exact: true, pressed: true }))
    .toBeVisible();
  const branch = screen.getByRole("combobox", { name: "Switch branch" });
  await branch.click();
  const listbox = page.getByRole("listbox", { name: "Switch branch" });
  await expect.element(listbox.getByRole("option", { name: "another-branch" })).toBeVisible();
  expectDarkTvPopup(listbox.element());
  await userEvent.keyboard("{Escape}");
  await screen.getByRole("button", { name: "Changes (1)" }).click();
  const explorer = screen.getByRole("complementary", { name: "File explorer" });
  await explorer.getByRole("button", { name: /src\/feature.ts/ }).click();
  const layout = screen.getByRole("group", { name: "Workbench layout" });
  for (const [name, id, diffMode] of [
    ["Three-column studio", "ide", "unified"],
    ["Wide Split", "wide-split", "split"],
    ["Split deck", "split-deck", "unified"],
  ] as const) {
    await layout.getByRole("button", { name }).click();
    expect(
      screen.container
        .querySelector("[data-workbench-layout]")
        ?.getAttribute("data-workbench-layout"),
    ).toBe(id);
    expect(code.getAttribute("data-workbench-code")).toBe(diffMode);
    expect(screen.container.querySelector("select")).toBeNull();
    const panes = [
      ...screen.container.querySelectorAll(
        "[data-workbench-explorer], [data-workbench-editor], [data-workbench-git]",
      ),
    ];
    panes.forEach((pane) => expectInside(pane));
    const [left, editor, git] = panes.map((pane) => pane.getBoundingClientRect());
    expect(left!.right).toBeLessThan(editor!.left);
    if (id === "ide") expect(editor!.right).toBeLessThan(git!.left);
    else expect(editor!.bottom).toBeLessThan(git!.top);
    await vi.waitFor(
      () => {
        const diff = code
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector("[data-diff]");
        expect(diff?.textContent).toContain("export const feature");
        expect(diff?.getAttribute("data-diff-type")).toBe(
          diffMode === "split" ? "split" : "single",
        );
      },
      { timeout: 5_000 },
    );
  }
  await expect.element(screen.getByText("Add the TV workbench")).toBeVisible();
  await screen.unmount();
  await using reopened = await render(workbench(atoms.registry), { router: "/tv/files" });
  await expect
    .element(reopened.getByRole("button", { name: "Split deck", pressed: true }))
    .toBeVisible();
  await reopened.getByRole("link", { name: "Back to conversation" }).click();
  await vi.waitFor(() =>
    expect(reopened.router?.state.location.pathname).toBe(`/tv/${tvTestId}/${shell.id}`),
  );
});

it("reads only opened folders and keeps their listing and expansion across views and route re-entry", async () => {
  using _settings = setup();
  await using _viewport = await tvTestViewport();
  using atoms = testRegistry();
  await using screen = await render(workbench(atoms.registry), { router: "/tv/files" });
  const folder = { name: "src", exact: true } as const;
  await expect.element(screen.getByRole("button", folder)).toBeVisible();
  expect(fake.listEntries.mock.calls).toEqual([[{ cwd: checkoutPath, directoryPath: "" }]]);
  await screen.getByRole("button", folder).click();
  const calls = [
    [{ cwd: checkoutPath, directoryPath: "" }],
    [{ cwd: checkoutPath, directoryPath: "src" }],
  ];
  await expect
    .element(screen.getByRole("button", { name: "feature.ts", exact: true }))
    .toBeVisible();
  expect(fake.listEntries.mock.calls).toEqual(calls);
  await screen.getByRole("button", { name: "Changes (1)" }).click();
  await screen.getByRole("button", { name: "Wide Split" }).click();
  await screen.getByRole("button", { name: "File tree" }).click();
  await screen.getByRole("button", { name: "Split deck" }).click();
  await expect
    .element(screen.getByRole("button", { name: "feature.ts", exact: true }))
    .toBeVisible();
  expect(fake.listEntries.mock.calls).toEqual(calls);
  await screen.unmount();
  await using reopened = await render(workbench(atoms.registry), { router: "/tv/files" });
  await expect
    .element(reopened.getByRole("button", { name: "feature.ts", exact: true }))
    .toBeVisible();
  expect(fake.listEntries.mock.calls).toEqual(calls);
  await reopened.getByRole("button", { name: "Refresh workbench" }).click();
  await vi.waitFor(() => expect(fake.listEntries.mock.calls).toEqual([...calls, ...calls]));
});

it("pages a large directory without piling up its rows in the DOM", async () => {
  using _settings = setup();
  await using _viewport = await tvTestViewport();
  fake.listEntries.mockReturnValue({
    entries: Array.from({ length: 2_500 }, (_, i) => ({ kind: "file", path: `file-${i}.ts` })),
    truncated: false,
  });
  using atoms = testRegistry();
  await using screen = await render(workbench(atoms.registry), { router: "/tv/files" });
  const explorer = screen.getByRole("complementary", { name: "File explorer" });
  await expect
    .element(explorer.getByRole("button", { name: "file-0.ts", exact: true }))
    .toBeVisible();
  expect(explorer.element().querySelectorAll("li")).toHaveLength(80);
  await explorer.getByRole("button", { name: "Show 80 more entries" }).click();
  await expect
    .element(explorer.getByRole("button", { name: "file-80.ts", exact: true }))
    .toBeVisible();
  expect(explorer.element().querySelectorAll("li")).toHaveLength(80);
  expect(fake.listEntries).toHaveBeenCalledTimes(1);
});

it("pages oversized source and patches without mounting the syntax viewer", async () => {
  using _settings = setup(true);
  await using _viewport = await tvTestViewport();
  const lines = Array.from({ length: 8_000 }, (_, i) => `line ${i}\n`);
  fake.readFile.mockReturnValue(lines.join(""));
  fake.diffPatch.mockReturnValue(patch + lines.map((line) => `+${line}`).join(""));
  using atoms = testRegistry();
  await using screen = await render(workbench(atoms.registry), { router: "/tv/files" });
  const explorer = screen.getByRole("complementary", { name: "File explorer" });
  await explorer.getByRole("button", { name: "src", exact: true }).click();
  await explorer.getByRole("button", { name: "feature.ts", exact: true }).click();
  const preview = screen.container.querySelector("[data-workbench-code]")!;
  const more = screen.getByRole("button", { name: "Show more of the preview" });
  await expect.element(more).toBeVisible();
  expect(preview.querySelector("pre")?.textContent).toBe(lines.slice(0, 400).join(""));
  await expect.element(screen.getByRole("button", { name: "Quick edit" })).toBeDisabled();
  await more.click();
  expect(preview.querySelector("pre")?.textContent).toBe(lines.slice(400, 800).join(""));
  await explorer.getByRole("button", { name: "Changes (1)" }).click();
  await explorer.getByRole("button", { name: /src\/feature.ts/ }).click();
  await vi.waitFor(() => expect(preview.querySelector("pre")?.textContent).toContain("diff --git"));
  expect(preview.querySelector("pre")?.textContent?.split("\n").length).toBeLessThanOrEqual(401);
  expect(preview.querySelector("diffs-container")).toBeNull();
});

it("keeps a read-only file out of edit mode and prefills the thread without sending", async () => {
  using _settings = setup();
  await using _viewport = await tvTestViewport();
  using atoms = testRegistry();
  await using screen = await render(workbench(atoms.registry), { router: "/tv/files" });
  await screen.getByRole("searchbox", { name: "Search files" }).fill("feature");
  await screen.getByRole("button", { name: "src/feature.ts", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Quick edit" })).toBeDisabled();
  useComposerDraftStore.getState().setPrompt(thread, "Preserve this draft.");
  await screen.getByRole("button", { name: "Ask the agent to edit this file" }).click();
  expect(readComposerDraftPrompt(thread)).toContain(
    'Preserve this draft.\n\nPlease help me modify "src/feature.ts"',
  );
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/tv/${tvTestId}/${shell.id}`),
  );
});

it("preserves unsaved tabs on Back and keeps a conflicting draft after the host rejects a save", async () => {
  using _settings = setup(true);
  await using _viewport = await tvTestViewport();
  using atoms = testRegistry();
  await using screen = await render(workbench(atoms.registry), { router: "/tv/files" });
  const edited = "export const feature = 'local draft';\n";
  const notes = "# Unsaved notes\n";
  const editor = screen.getByRole("textbox", { name: "Edit file contents" });
  await screen.getByRole("button", { name: "src", exact: true }).click();
  await screen.getByRole("button", { name: "feature.ts", exact: true }).click();
  await screen.getByRole("button", { name: "Quick edit" }).click();
  await editor.fill(edited);
  await screen.getByRole("button", { name: "README.md", exact: true }).click();
  await screen.getByRole("button", { name: "Quick edit" }).click();
  await editor.fill(notes);

  await screen.getByRole("link", { name: "Back to conversation" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/tv/${tvTestId}/${shell.id}`),
  );
  await screen.unmount();
  await using reopened = await render(workbench(atoms.registry), { router: "/tv/files" });
  const restored = reopened.getByRole("textbox", { name: "Edit file contents" });
  const tabs = reopened.getByRole("group", { name: "Open files" });
  const readmeTab = tabs.getByRole("button", { name: "README.md •", exact: true });
  await expect.element(readmeTab).toHaveAttribute("aria-description", "Unsaved changes");
  await expect.element(restored).toHaveValue(edited);
  await readmeTab.click();
  await expect.element(restored).toHaveValue(notes);

  fake.writeFile.mockImplementationOnce(async () => {
    fake.readFile.mockReturnValue("# Host edit\n");
    return AsyncResult.failure(
      Cause.fail(new ProjectWriteFileConflictError({ relativePath: "README.md" })),
    );
  });
  const save = reopened.getByRole("button", { name: "Save file" });
  await save.click();
  await expect
    .element(reopened.getByRole("alert").filter({ hasText: "The file changed on the host" }))
    .toBeVisible();
  await expect.element(restored).toHaveValue(notes);
  await expect.element(save).toBeDisabled();
  expect(fake.writeFile).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: {
      cwd: checkoutPath,
      relativePath: "README.md",
      contents: notes,
      expectedSha256: "a".repeat(64),
    },
  });
});

it("saves a permitted edit to the checkout and sends the typed Git commit message", async () => {
  using _settings = setup(true);
  await using _viewport = await tvTestViewport();
  using atoms = testRegistry();
  await using screen = await render(workbench(atoms.registry), { router: "/tv/files" });
  await screen.getByRole("button", { name: "src", exact: true }).click();
  await screen.getByRole("button", { name: "feature.ts", exact: true }).click();
  await screen.getByRole("button", { name: "Quick edit" }).click();
  const editor = screen.getByRole("textbox", { name: "Edit file contents" });
  await expect.element(editor).toHaveValue(originalSource);
  const next = "export const feature = 'updated';\n";
  await editor.fill(next);
  await screen.getByRole("button", { name: "Save file" }).click();
  expect(fake.writeFile).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: {
      cwd: checkoutPath,
      relativePath: changedFile.path,
      contents: next,
      expectedSha256: "a".repeat(64),
    },
  });
  const commit = screen.getByRole("button", { name: "Commit", exact: true });
  await expect.element(commit).toBeDisabled();
  await screen.getByRole("textbox", { name: "Commit message" }).fill("Update workbench fixture");
  await commit.click();
  expect(fake.stagedAction).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "commit",
      commitMessage: "Update workbench fixture",
      projectId: project.id,
      threadId: shell.id,
    }),
  );
});
