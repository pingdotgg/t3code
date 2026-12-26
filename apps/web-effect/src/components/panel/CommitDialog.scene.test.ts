import { GitRefName } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";

import { I18n } from "../../i18n/I18n.ts";
import { commitDialogStatus } from "../../queries/LiveVcsStatus.ts";
import { RpcUnavailableError } from "../../services/Environments.ts";
import { CommitDialog, CommitDialogEvents } from "./CommitDialog.ts";

const props = {
  folderName: "api",
  branch: "t3/feature",
  isDefaultBranch: false,
  files: null,
  filesError: null,
  initialMessage: "",
  initialExcluded: [],
  canCommit: true,
  canCreateBranch: true,
  canOpenFiles: true,
} as const;

it.effect("the dialog shows its branch while the files load, then offers Retry if they fail", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommitDialog, props);
    s.shared(I18n, { locale: "en" })
      .expect(Locator.text("t3/feature", { exact: false }))
      .toExist()
      .expect(Locator.text("none", { exact: false }))
      .toBeAbsent()
      .expect(HtmlLocator.role("button", { name: "Commit" }))
      .toBeDisabled();
    const failed = yield* HtmlScene.make(CommitDialog, { ...props, filesError: "Git failed" });
    failed
      .shared(I18n, { locale: "en" })
      .expect(HtmlLocator.role("alert"))
      .toHaveText(/Git failed/)
      .click(HtmlLocator.role("button", { name: "Retry" }))
      .emitted(CommitDialogEvents.RequestedRetryFiles());
  }),
);

it.effect("in Edit mode, pressing a file's name toggles it, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommitDialog, {
      ...props,
      canOpenFiles: false,
      files: [{ path: "src/index.ts", insertions: 3, deletions: 1 }],
    });
    s.shared(I18n, { locale: "en" })
      .click(HtmlLocator.role("button", { name: "Edit" }))
      .expect(HtmlLocator.role("button", { name: "Include src/index.ts" }))
      .toHaveAttribute("aria-pressed", "true")
      .click(HtmlLocator.role("button", { name: "Include src/index.ts" }))
      .expect(HtmlLocator.role("button", { name: "Include src/index.ts" }))
      .toHaveAttribute("aria-pressed", "false")
      .expect(Locator.text("Excluded", { exact: false }))
      .toExist()
      .expect(HtmlLocator.role("checkbox", { name: "Include src/index.ts" }))
      .toHaveAttribute("aria-checked", "false")
      .click(HtmlLocator.role("button", { name: "Include src/index.ts" }))
      .expect(Locator.text("Excluded", { exact: false }))
      .toBeAbsent();
  }),
);

it.effect(
  "a failed commit's dialog opens with its message and left-out files, and reports them again, as apps/web (#64736)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommitDialog, {
        ...props,
        canOpenFiles: false,
        files: [
          { path: "now.txt", insertions: 1, deletions: 0 },
          { path: "later.txt", insertions: 1, deletions: 0 },
        ],
        initialMessage: "Explain the change",
        initialExcluded: ["later.txt"],
      });
      s.shared(I18n, { locale: "en" })
        .expect(HtmlLocator.label("Commit message"))
        .toHaveValue("Explain the change")
        .expect(Locator.text("Excluded", { exact: false }))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Commit" }))
        .emitted(
          CommitDialogEvents.RequestedCommit({
            message: "Explain the change",
            featureBranch: false,
            filePaths: ["now.txt"],
            excluded: ["later.txt"],
          }),
        );
    }),
);

const status = (refName: string, filesOmitted: boolean) => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: GitRefName.make(refName),
  hasWorkingTreeChanges: true,
  workingTree: {
    files: [{ path: "src/index.ts", insertions: 1, deletions: 0 }],
    insertions: 1,
    deletions: 0,
    ...(filesOmitted ? { filesOmitted } : {}),
  },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
});

it("the commit dialog's files wait for a listing of the current branch", () => {
  const current = status("t3/feature", true);
  assert.deepStrictEqual(commitDialogStatus([], current), {
    status: current,
    files: null,
    error: null,
  });
  const stale = status("main", false);
  assert.isNull(commitDialogStatus([{ result: AsyncResult.success(stale) }], current).files);
  const full = status("t3/feature", false);
  assert.deepStrictEqual(
    commitDialogStatus([{ result: AsyncResult.success(full) }], current).files,
    full.workingTree.files,
  );
  assert.strictEqual(
    commitDialogStatus([{ result: AsyncResult.fail(new RpcUnavailableError()) }], current).error,
    "RPC is unavailable in memory mode",
  );
});
