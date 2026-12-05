import {
  EnvironmentId,
  SourceControlProviderKind,
  ThreadId,
  type VcsStatusResult,
} from "@t3tools/contracts";
import type { RunVcsStackedActionInput } from "@t3tools/client-runtime/state/vcs";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { GitActionsControl, PublishRepositoryDialog } from "./GitActionsControl";

const publish = vi.hoisted(() => ({ run: vi.fn() }));
const commit = vi.hoisted(() => ({
  status: undefined as VcsStatusResult | undefined,
  fullStatusQuery: undefined as
    | {
        readonly data: VcsStatusResult | null;
        readonly error: string | null;
        readonly isPending: boolean;
        readonly refresh: () => void;
      }
    | undefined,
  run: vi.fn(),
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: { readonly label?: readonly [string, ...unknown[]] } | null) => {
    if (
      commit.fullStatusQuery !== undefined &&
      atom?.label?.[0]?.includes('"omitWorkingTreeFiles":false')
    ) {
      return commit.fullStatusQuery;
    }
    return {
      data: {
        ...commit.status,
        sources: [],
        versionControlSystems: [],
        sourceControlProviders: [["github", "GitHub"] as const, ["gitlab", "GitLab"] as const].map(
          ([kind, label]) => ({
            kind: SourceControlProviderKind.make(kind),
            label,
            status: "available",
            version: Option.none(),
            installHint: `Install ${label}`,
            detail: Option.none(),
            auth: {
              status: "authenticated",
              account: Option.none(),
              host: Option.none(),
              detail: Option.none(),
            },
          }),
        ),
      },
      error: null,
      isPending: false,
      refresh: () => {},
    };
  },
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: commit.run }),
  useSourceControlActionRunning: vi.fn(),
  useVcsInitAction: vi.fn(),
  useVcsPullAction: vi.fn(),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: publish.run,
  }),
}));

function setup() {
  commit.status = undefined;
  commit.fullStatusQuery = undefined;
  publish.run.mockReset();
  publish.run.mockReturnValue(new Promise(() => {}));
}

it("keeps composition Enter in the repository path from publishing", async () => {
  setup();
  await using _screen = await render(
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={undefined}
    />,
  );
  await page.getByRole("button", { name: "Next" }).click();
  const path = page.getByRole("textbox", { name: "Repository" });
  await expect.element(path).toHaveFocus();
  await path.fill("octo/repo");

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      ...nativeEvent,
      bubbles: true,
      cancelable: true,
    });
    await act(() => path.element().dispatchEvent(event));
    expect(publish.run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  }

  await userEvent.keyboard("{Enter}");
  expect(publish.run).toHaveBeenCalledOnce();
});

it("keeps the submitted provider in the publish summary", async () => {
  setup();
  const published = Promise.withResolvers<unknown>();
  publish.run.mockReturnValue(published.promise);
  let offeredProviders = { gitlab: true };
  const ui = () => (
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={offeredProviders}
    />
  );
  await using screen = await render(ui());
  await page.getByRole("radio", { name: "GitLab", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("textbox", { name: "Repository" }).fill("demo/new-repository");
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  expect(publish.run).toHaveBeenCalledWith(expect.objectContaining({ provider: "gitlab" }));
  offeredProviders = { gitlab: false };
  await screen.rerender(ui());

  const url = "https://gitlab.invalid/demo/new-repository";
  await act(async () => {
    published.resolve(
      AsyncResult.success({
        repository: { provider: "gitlab", nameWithOwner: "demo/new-repository", url, sshUrl: url },
        remoteName: "origin",
        remoteUrl: url,
        branch: "main",
        status: "pushed",
      }),
    );
    await published.promise;
  });
  await expect.element(page.getByRole("heading", { name: "Repository published" })).toBeVisible();
  expect(page.getByText(/^main is now live on /).element().textContent).toBe(
    "main is now live on GitLab.",
  );
  await expect.element(page.getByRole("button", { name: "Open on GitLab" })).toBeVisible();
});

it("does not show a dismissed attempt's failure after reopening", async () => {
  setup();
  const attempt = Promise.withResolvers<AsyncResult.AsyncResult<never, Error>>();
  publish.run.mockReturnValue(attempt.promise);
  function Harness() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Reopen
        </button>
        <PublishRepositoryDialog
          open={open}
          onOpenChange={setOpen}
          environmentId={null}
          threadRef={null}
          gitCwd="/repo"
          offeredProviders={undefined}
        />
      </>
    );
  }
  await using _screen = await render(<Harness />);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("textbox", { name: "Repository" }).fill("octo/repo");
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  expect(publish.run).toHaveBeenCalledOnce();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await act(async () => {
    attempt.resolve(AsyncResult.failure(Cause.fail(new Error("Repository name was rejected"))));
    await attempt.promise;
  });

  await page.getByRole("button", { name: "Reopen" }).click();
  await page.getByRole("button", { name: "Next" }).click();
  await expect.element(page.getByRole("textbox", { name: "Repository" })).toBeVisible();
  expect(page.getByRole("alert").query()).toBeNull();
});

it("keeps edits to a retry selection when branch status arrives after the failure", async () => {
  const status: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: ["include.txt", "later.txt", "also-later.txt"].map((path) => ({
        path,
        insertions: 1,
        deletions: 0,
      })),
      insertions: 3,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  commit.status = status;
  commit.run.mockReset();
  commit.run.mockImplementation(async ({ actionId, onProgress }: RunVcsStackedActionInput) => {
    onProgress?.({
      actionId,
      cwd: "/repo",
      action: "commit",
      kind: "action_failed",
      phase: "commit",
      message: "Commit rejected",
      createdBranch: "feature/retry",
    });
    return AsyncResult.failure(Cause.fail(new Error("Commit rejected")));
  });
  const ui = () => (
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />
  );
  await using screen = await render(ui());
  const openCommit = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
  };
  await openCommit();
  await page.getByRole("checkbox", { name: "Include later.txt", exact: true }).click();
  await act(() => {
    page
      .getByRole("button", { name: "Commit on new branch", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(commit.run).toHaveBeenCalledOnce();
  expect(commit.run).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "commit",
      featureBranch: true,
      expectedBranch: "main",
    }),
  );

  await openCommit();
  await page.getByRole("checkbox", { name: "Include also-later.txt" }).click();
  commit.status = { ...status, refName: "feature/retry", isDefaultRef: false };
  await screen.rerender(ui());

  await expect
    .element(page.getByRole("checkbox", { name: "Include later.txt", exact: true }))
    .not.toBeChecked();
  await expect
    .element(page.getByRole("checkbox", { name: "Include also-later.txt" }))
    .not.toBeChecked();
});

it("shows full-file subscription errors with retry for initial and refresh failures without exposing stale files", async () => {
  setup();
  const refresh = vi.fn();
  const slimStatus: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [],
      filesOmitted: true,
      fileCount: 3,
      insertions: 12,
      deletions: 2,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  const retainedFullStatus: VcsStatusResult = {
    ...slimStatus,
    workingTree: {
      files: [{ path: "stale.txt", insertions: 2, deletions: 0 }],
      insertions: 2,
      deletions: 0,
    },
  };
  commit.status = slimStatus;
  commit.fullStatusQuery = {
    data: null,
    error: "Failed to read working tree files.",
    isPending: false,
    refresh,
  };
  const ui = () => (
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />
  );
  await using screen = await render(ui());
  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Commit", exact: true }).click();

  await expect
    .element(
      page.getByRole("alert").getByText("Failed to read working tree files.", { exact: true }),
    )
    .toBeVisible();
  expect(page.getByText("none", { exact: true }).query()).toBeNull();

  await page.getByRole("button", { name: "Retry", exact: true }).click();
  expect(refresh).toHaveBeenCalledOnce();

  // Initial retry succeeds and loads full files.
  commit.fullStatusQuery = {
    data: retainedFullStatus,
    error: null,
    isPending: false,
    refresh,
  };
  await screen.rerender(ui());

  expect(page.getByRole("alert").query()).toBeNull();
  await expect
    .element(page.getByRole("button", { name: "Open stale.txt in editor" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Commit", exact: true })).toBeEnabled();
  await expect
    .element(page.getByRole("button", { name: "Commit on new branch", exact: true }))
    .toBeEnabled();

  // Subsequent refresh failure with retained full-file data still shows the error and hides/disables stale files.
  commit.fullStatusQuery = {
    data: retainedFullStatus,
    error: "Failed to refresh working tree files.",
    isPending: false,
    refresh,
  };
  await screen.rerender(ui());

  await expect
    .element(
      page.getByRole("alert").getByText("Failed to refresh working tree files.", { exact: true }),
    )
    .toBeVisible();
  expect(page.getByRole("button", { name: "Open stale.txt in editor" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Edit", exact: true }).query()).toBeNull();
  await expect.element(page.getByRole("button", { name: "Commit", exact: true })).toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "Commit on new branch", exact: true }))
    .toBeDisabled();

  await page.getByRole("button", { name: "Retry", exact: true }).click();
  expect(refresh).toHaveBeenCalledTimes(2);

  // While the retry is in flight, stale retained files stay hidden and uncommittable.
  commit.fullStatusQuery = {
    data: retainedFullStatus,
    error: "Failed to refresh working tree files.",
    isPending: true,
    refresh,
  };
  await screen.rerender(ui());

  expect(page.getByRole("alert").query()).toBeNull();
  expect(page.getByRole("button", { name: "Open stale.txt in editor" }).query()).toBeNull();
  await expect.element(page.getByRole("button", { name: "Commit", exact: true })).toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "Commit on new branch", exact: true }))
    .toBeDisabled();

  // Settling cleanly restores the current working tree view.
  commit.fullStatusQuery = {
    data: {
      ...slimStatus,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    },
    error: null,
    isPending: false,
    refresh,
  };
  await screen.rerender(ui());

  expect(page.getByRole("alert").query()).toBeNull();
  await expect.element(page.getByText("none", { exact: true })).toBeVisible();
});

it("treats mismatched full-file status as pending and keeps exclusions until matching branch status arrives", async () => {
  setup();
  commit.run.mockReset();
  commit.run.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Commit rejected"))));
  const mainSlim: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [],
      filesOmitted: true,
      fileCount: 2,
      insertions: 4,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  const mainFull: VcsStatusResult = {
    ...mainSlim,
    workingTree: {
      files: [
        { path: "keep.txt", insertions: 2, deletions: 0 },
        { path: "exclude.txt", insertions: 2, deletions: 0 },
      ],
      insertions: 4,
      deletions: 0,
    },
  };
  const featureSlim: VcsStatusResult = {
    ...mainSlim,
    isDefaultRef: false,
    refName: "feature/next",
  };
  const featureFull: VcsStatusResult = {
    ...featureSlim,
    workingTree: {
      files: [
        { path: "exclude.txt", insertions: 1, deletions: 0 },
        { path: "feature.txt", insertions: 3, deletions: 0 },
      ],
      insertions: 4,
      deletions: 0,
    },
  };

  commit.status = mainSlim;
  commit.fullStatusQuery = {
    data: mainFull,
    error: null,
    isPending: false,
    refresh: () => {},
  };
  const ui = () => (
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />
  );
  await using screen = await render(ui());
  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Commit", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("main", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Default branch", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  await dialog.getByRole("checkbox", { name: "Include exclude.txt", exact: true }).click();
  await expect
    .element(dialog.getByRole("checkbox", { name: "Include exclude.txt", exact: true }))
    .not.toBeChecked();

  // Slim status advances to the new branch before full-file status catches up.
  commit.status = featureSlim;
  await screen.rerender(ui());

  await expect.element(dialog.getByText("feature/next", { exact: true })).toBeVisible();
  expect(dialog.getByText("main", { exact: true }).query()).toBeNull();
  expect(dialog.getByText("Default branch", { exact: true }).query()).toBeNull();
  await expect.element(dialog.getByRole("status", { name: "Loading" })).toBeVisible();
  expect(dialog.getByText("none", { exact: true }).query()).toBeNull();
  expect(dialog.getByRole("button", { name: "Open keep.txt in editor" }).query()).toBeNull();
  expect(dialog.getByRole("button", { name: "Edit", exact: true }).query()).toBeNull();
  await expect.element(dialog.getByRole("button", { name: "Commit", exact: true })).toBeDisabled();
  await expect
    .element(dialog.getByRole("button", { name: "Commit on new branch", exact: true }))
    .toBeDisabled();

  // Exclusions were not cleared prematurely while waiting for full status to match.
  commit.status = mainSlim;
  await screen.rerender(ui());

  await expect.element(dialog.getByText("main", { exact: true })).toBeVisible();
  await expect
    .element(dialog.getByRole("checkbox", { name: "Include exclude.txt", exact: true }))
    .not.toBeChecked();

  commit.status = featureSlim;
  await screen.rerender(ui());
  await expect.element(dialog.getByRole("status", { name: "Loading" })).toBeVisible();

  // Full-file status arrives for the new branch: branch, files, and exclusions update together.
  commit.fullStatusQuery = {
    data: featureFull,
    error: null,
    isPending: false,
    refresh: () => {},
  };
  await screen.rerender(ui());

  await expect.element(dialog.getByText("feature/next", { exact: true })).toBeVisible();
  expect(dialog.getByText("Default branch", { exact: true }).query()).toBeNull();
  expect(dialog.getByRole("status", { name: "Loading" }).query()).toBeNull();
  expect(dialog.getByRole("button", { name: "Open keep.txt in editor" }).query()).toBeNull();
  await expect
    .element(dialog.getByRole("button", { name: "Open feature.txt in editor" }))
    .toBeVisible();
  await expect
    .element(dialog.getByRole("checkbox", { name: "Include exclude.txt", exact: true }))
    .toBeChecked();
  await expect.element(dialog.getByRole("button", { name: "Commit", exact: true })).toBeEnabled();

  await act(() => {
    dialog
      .getByRole("button", { name: "Commit", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await expect.element(dialog).not.toBeInTheDocument();
  expect(commit.run).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: "commit",
      expectedBranch: "feature/next",
    }),
  );
});

it("keeps excluded files when reopening after a failed feature-branch commit with stale cached full status", async () => {
  setup();
  const refresh = vi.fn();
  const mainSlim: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [],
      filesOmitted: true,
      fileCount: 2,
      insertions: 4,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  const mainFull: VcsStatusResult = {
    ...mainSlim,
    workingTree: {
      files: [
        { path: "include.txt", insertions: 2, deletions: 0 },
        { path: "later.txt", insertions: 2, deletions: 0 },
      ],
      insertions: 4,
      deletions: 0,
    },
  };
  const featureSlim: VcsStatusResult = {
    ...mainSlim,
    isDefaultRef: false,
    refName: "feature/retry",
  };
  const featureFull: VcsStatusResult = {
    ...featureSlim,
    workingTree: {
      files: [
        { path: "include.txt", insertions: 2, deletions: 0 },
        { path: "later.txt", insertions: 2, deletions: 0 },
      ],
      insertions: 4,
      deletions: 0,
    },
  };

  commit.status = mainSlim;
  commit.fullStatusQuery = {
    data: mainFull,
    error: null,
    isPending: false,
    refresh,
  };
  commit.run.mockReset();
  commit.run.mockImplementationOnce(async ({ actionId, onProgress }: RunVcsStackedActionInput) => {
    onProgress?.({
      actionId,
      cwd: "/repo",
      action: "commit",
      kind: "action_failed",
      phase: "commit",
      message: "Commit rejected",
      createdBranch: "feature/retry",
    });
    return AsyncResult.failure(Cause.fail(new Error("Commit rejected")));
  });
  commit.run.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Retry rejected"))));

  const ui = () => (
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />
  );
  await using screen = await render(ui());
  const openCommit = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };

  await openCommit();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  await dialog.getByRole("checkbox", { name: "Include later.txt", exact: true }).click();
  await act(() => {
    dialog
      .getByRole("button", { name: "Commit on new branch", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await expect.element(dialog).not.toBeInTheDocument();
  expect(commit.run).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "commit",
      featureBranch: true,
      expectedBranch: "main",
      filePaths: ["include.txt"],
    }),
  );

  // Slim status advances to the created feature branch while the dialog is closed,
  // keeping exclusions. Cached full-file status still holds the previous branch within the idle TTL.
  commit.status = featureSlim;
  await screen.rerender(ui());

  await openCommit();
  await expect.element(dialog.getByText("feature/retry", { exact: true })).toBeVisible();
  expect(dialog.getByText("main", { exact: true }).query()).toBeNull();
  expect(dialog.getByText("Default branch", { exact: true }).query()).toBeNull();
  await expect.element(dialog.getByRole("status", { name: "Loading" })).toBeVisible();
  expect(dialog.getByText("none", { exact: true }).query()).toBeNull();
  expect(dialog.getByRole("button", { name: "Open include.txt in editor" }).query()).toBeNull();
  await expect.element(dialog.getByRole("button", { name: "Commit", exact: true })).toBeDisabled();
  await expect
    .element(dialog.getByRole("button", { name: "Commit on new branch", exact: true }))
    .toBeDisabled();

  // If the full-file refresh errors while still holding stale old-branch data, surface the error
  // instead of spinning forever and keep exclusions intact.
  commit.fullStatusQuery = {
    data: mainFull,
    error: "Failed to refresh working tree files.",
    isPending: false,
    refresh,
  };
  await screen.rerender(ui());
  await expect
    .element(
      dialog.getByRole("alert").getByText("Failed to refresh working tree files.", { exact: true }),
    )
    .toBeVisible();
  expect(dialog.getByRole("status", { name: "Loading" }).query()).toBeNull();
  await expect.element(dialog.getByRole("button", { name: "Commit", exact: true })).toBeDisabled();

  // Fresh full-file status for the new branch arrives: exclusions survive intact.
  commit.fullStatusQuery = {
    data: featureFull,
    error: null,
    isPending: false,
    refresh,
  };
  await screen.rerender(ui());

  expect(dialog.getByRole("alert").query()).toBeNull();
  expect(dialog.getByRole("status", { name: "Loading" }).query()).toBeNull();
  await expect
    .element(dialog.getByRole("button", { name: "Open include.txt in editor" }))
    .toBeVisible();
  await expect.element(dialog.getByText("(1 of 2)", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  await expect
    .element(dialog.getByRole("checkbox", { name: "Include include.txt", exact: true }))
    .toBeChecked();
  await expect
    .element(dialog.getByRole("checkbox", { name: "Include later.txt", exact: true }))
    .not.toBeChecked();

  await act(() => {
    dialog
      .getByRole("button", { name: "Commit", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await expect.element(dialog).not.toBeInTheDocument();
  expect(commit.run).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: "commit",
      expectedBranch: "feature/retry",
      filePaths: ["include.txt"],
    }),
  );
  const retryCall = commit.run.mock.calls.at(-1)?.[0] as RunVcsStackedActionInput | undefined;
  expect(retryCall?.featureBranch).toBeUndefined();
});

it("passes expectedBranch once commit-files match slim status and handles detached HEAD mismatches", async () => {
  setup();
  const mainSlim: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [],
      filesOmitted: true,
      fileCount: 1,
      insertions: 2,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  const mainFull: VcsStatusResult = {
    ...mainSlim,
    workingTree: {
      files: [{ path: "keep.txt", insertions: 2, deletions: 0 }],
      insertions: 2,
      deletions: 0,
    },
  };
  const featureSlim: VcsStatusResult = {
    ...mainSlim,
    isDefaultRef: false,
    refName: "feature/next",
  };
  const featureFull: VcsStatusResult = {
    ...featureSlim,
    workingTree: {
      files: [{ path: "feature.txt", insertions: 2, deletions: 0 }],
      insertions: 2,
      deletions: 0,
    },
  };
  const detachedFull: VcsStatusResult = {
    ...mainFull,
    isDefaultRef: false,
    refName: null,
  };
  const detachedSlim: VcsStatusResult = {
    ...detachedFull,
    workingTree: mainSlim.workingTree,
  };

  commit.run.mockReset();
  commit.run.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Commit rejected"))));
  commit.status = featureSlim;
  commit.fullStatusQuery = {
    data: mainFull,
    error: null,
    isPending: false,
    refresh: () => {},
  };
  const ui = () => (
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />
  );
  await using screen = await render(ui());
  const openCommit = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };

  const clickDialogCommit = async () => {
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    await act(() => {
      dialog
        .getByRole("button", { name: "Commit", exact: true })
        .element()
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await expect.element(dialog).not.toBeInTheDocument();
  };

  // Slim status moved to feature/next while full status still holds main: wait before allowing commit.
  await openCommit();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("feature/next", { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("status", { name: "Loading" })).toBeVisible();
  expect(dialog.getByRole("button", { name: "Open keep.txt in editor" }).query()).toBeNull();
  await expect.element(dialog.getByRole("button", { name: "Commit", exact: true })).toBeDisabled();

  commit.fullStatusQuery = {
    data: featureFull,
    error: null,
    isPending: false,
    refresh: () => {},
  };
  await screen.rerender(ui());
  await expect.element(dialog.getByRole("button", { name: "Commit", exact: true })).toBeEnabled();
  await clickDialogCommit();
  expect(commit.run).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: "commit",
      expectedBranch: "feature/next",
    }),
  );

  // Detached HEAD mismatch (slim refName === null vs stale named-branch full status) stays pending.
  commit.status = detachedSlim;
  await screen.rerender(ui());
  await openCommit();
  await expect.element(dialog.getByText("(detached HEAD)", { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("status", { name: "Loading" })).toBeVisible();
  expect(dialog.getByRole("button", { name: "Open feature.txt in editor" }).query()).toBeNull();
  await expect.element(dialog.getByRole("button", { name: "Commit", exact: true })).toBeDisabled();

  // Detached HEAD must omit expectedBranch once full status matches detached HEAD.
  commit.fullStatusQuery = {
    data: detachedFull,
    error: null,
    isPending: false,
    refresh: () => {},
  };
  await screen.rerender(ui());
  await expect.element(dialog.getByRole("button", { name: "Commit", exact: true })).toBeEnabled();
  await clickDialogCommit();
  expect(commit.run).toHaveBeenCalledTimes(2);
  const detachedCall = commit.run.mock.calls[1]?.[0] as RunVcsStackedActionInput | undefined;
  expect(detachedCall?.action).toBe("commit");
  expect(detachedCall?.expectedBranch).toBeUndefined();
});
