import "../index.css";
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
import { GitActionsControl } from "./GitActionsControl";
import { PublishRepositoryDialog } from "./PublishRepositoryDialog";
import { SharedTooltipProvider } from "./ui/shared-tooltip";

const publish = vi.hoisted(() => ({ run: vi.fn() }));
const commit = vi.hoisted(() => ({
  status: undefined as VcsStatusResult | undefined,
  run: vi.fn(),
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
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
  }),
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
  // The redesigned dialog asks for the owner and the name on one page.
  await page.getByPlaceholder("owner").fill("octo");
  const path = page.getByRole("textbox", { name: "Repository" });
  await path.fill("repo");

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
  await page.getByRole("button", { name: "GitLab", exact: true }).click();
  await page.getByPlaceholder("owner").fill("demo");
  await page.getByRole("textbox", { name: "Repository" }).fill("new-repository");
  await page.getByRole("button", { name: /^Publish/ }).click();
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
  await page.getByPlaceholder("owner").fill("octo");
  await page.getByRole("textbox", { name: "Repository" }).fill("repo");
  await page.getByRole("button", { name: /^Publish/ }).click();
  expect(publish.run).toHaveBeenCalledOnce();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await act(async () => {
    attempt.resolve(AsyncResult.failure(Cause.fail(new Error("Repository name was rejected"))));
    await attempt.promise;
  });

  await page.getByRole("button", { name: "Reopen" }).click();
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
    // The menu item shows how many files it commits.
    await page.getByRole("menuitem", { name: /^Commit\s*\d/ }).click();
  };
  await openCommit();
  await page.getByRole("checkbox", { name: "Include later.txt", exact: true }).click();
  await page.getByRole("combobox", { name: "Branch" }).click();
  await page.getByRole("option", { name: /^New branch/ }).click();
  await act(() => {
    page
      .getByRole("button", { name: /^Commit on new branch/ })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(commit.run).toHaveBeenCalledOnce();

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

it("shows one tooltip at a time on the panel Changes row across label hover, row hover, and focus", async () => {
  setup();
  commit.status = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [{ path: "src/app.ts", insertions: 12, deletions: 3 }],
      insertions: 12,
      deletions: 3,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  await using _screen = await render(
    <SharedTooltipProvider>
      <div className="p-16">
        <GitActionsControl
          threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
          target={{ key: "repo", cwd: "/repo", name: "Repo" }}
          displayMode="panel"
          showActions={false}
          showChanges
          onOpenChanges={() => {}}
        />
        <button type="button">Outside</button>
      </div>
    </SharedTooltipProvider>,
  );

  const label = page.getByText("Uncommitted");
  const count = page.getByText("+12");
  const outside = page.getByRole("button", { name: "Outside" });

  await userEvent.hover(label);
  await vi.waitFor(() => {
    const popups = [...document.querySelectorAll('[data-slot="tooltip-popup"]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(popups).toEqual(["Uncommitted"]);
  });

  await userEvent.hover(count);
  await vi.waitFor(() => {
    const popups = [...document.querySelectorAll('[data-slot="tooltip-popup"]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(popups).toHaveLength(1);
    expect(popups[0]).toContain("Code");
    expect(popups[0]).toContain("Total");
  });

  await userEvent.hover(outside);
  await vi.waitFor(() => {
    expect(document.querySelectorAll('[data-slot="tooltip-popup"]')).toHaveLength(0);
  });

  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() => {
    const popups = [...document.querySelectorAll('[data-slot="tooltip-popup"]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(popups).toHaveLength(1);
    expect(popups[0]).toContain("Total");
  });
});
