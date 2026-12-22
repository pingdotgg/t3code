import {
  GitRefName,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mSource } from "gt-i18n";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { I18n } from "../../i18n/I18n.ts";
import { CopyWithoutSegmentBreak, FitMiddleTruncateHead } from "../../ui/MiddleTruncate.ts";
import { SidebarPreviewCheckout } from "./SidebarBranchMismatch.ts";
import { ThreadPreviewCard } from "./SidebarOverlays.ts";
import { sidebarThreadOf } from "./sidebarLogic.ts";
import { SidebarMessage } from "./sidebarSchema.ts";

const thread = sidebarThreadOf({
  id: ThreadId.make("thread-1"),
  environmentId: LOCAL_ENVIRONMENT_ID,
  projectId: ProjectId.make("proj-1"),
  title: "Port the hover card",
  status: "idle",
  provider: ProviderInstanceId.make("codex"),
  providerInstanceHistory: [ProviderInstanceId.make("claude")],
  model: "gpt-6",
  interactionMode: "default",
  runtimeMode: "full-access",
  branch: "t3code/port-the-hover-card-to-the-effect-sidebar",
  worktreePath: "/Users/julius/.t3/worktrees/codething-mvp/t3-port-hover-card",
  updatedAt: "2026-11-26T03:00:00.000Z",
  latestMessagePreview: null,
  hasPendingApproval: false,
  lastError: null,
});

const host = (card: {
  readonly title: string;
  readonly projectLabel: string;
  readonly environmentLabel?: string;
}) =>
  Html.component({
    name: "PreviewCardHost",
    model: Schema.Null,
    message: SidebarMessage,
  }).make({
    init: () => null,
    update: () => null,
    view: (h) =>
      ThreadPreviewCard(h, mSource, {
        thread: { ...thread, title: card.title },
        project: undefined,
        projectLabel: card.projectLabel,
        environmentLabel: card.environmentLabel ?? "Build box",
        machineKind: "mac-mini",
        brand: null,
        modelLabel: "GPT 6",
        previousProviders: ["Claude"],
        runningTerminals: 2,
        hostPressureNote: null,
        checkout: { cwd: thread.worktreePath ?? null, tracksFolders: false, comparedBranch: null },
        listsPullRequests: true,
      }),
  });

const Host = host({ title: thread.title, projectLabel: "codething-mvp" });

it.effect("the thread hover card draws what apps/web's does", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Host, {});
    s.expect(Locator.text("Handed off from Claude"))
      .toExist()
      .expect(Locator.text("2 terminal processes running"))
      .toExist()
      .expect(Locator.text("Build box"))
      .toExist();
  }),
);

it.effect(
  "the hover card lays right-to-left titles and project names out right to left, as apps/web",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(
        host({ title: "إصلاح Sidebar في الإصدار", projectLabel: "مشروع React الجديد" }),
        {},
      );
      s.expect(Locator.text("إصلاح Sidebar في الإصدار"))
        .toHaveAttribute("dir", "rtl")
        .expect(Locator.text("مشروع React الجديد"))
        .toHaveAttribute("dir", "rtl")
        .expect(Locator.text("Build box"))
        .toHaveAttribute("dir", "ltr");
    }),
);

it.effect("the hover card lays a right-to-left machine name out right to left, as apps/web", () =>
  Effect.gen(function* () {
    const machineName = "حاسوب المكتب الرئيسي في الطابق الثاني";
    const s = yield* HtmlScene.make(
      host({ title: thread.title, projectLabel: "codething-mvp", environmentLabel: machineName }),
      {},
    );
    s.expect(Locator.text(machineName)).toHaveAttribute("dir", "rtl");
  }),
);

const status = (isRepo: boolean): VcsStatusResult => ({
  isRepo,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: GitRefName.make("main"),
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
});

const checkoutRows = (isRepo: boolean) =>
  Effect.gen(function* () {
    const cwd = thread.worktreePath ?? "";
    const s = yield* HtmlScene.make(SidebarPreviewCheckout, {
      environmentId: LOCAL_ENVIRONMENT_ID,
      cwd,
      branch: thread.branch,
      worktreePath: thread.worktreePath ?? null,
      tracksFolders: false,
      comparedBranch: null,
      hostPressureNote: null,
    });
    // The rows cut their middles to fit, measured once they mount.
    return s
      .shared(I18n, { locale: "en" })
      .expectMount(FitMiddleTruncateHead({ head: "t3code/port-the-hover-card-to-the-effect-" }))
      .expectMount(FitMiddleTruncateHead({ head: "t3-port-" }))
      .expectMount(
        Locator.attr("title", "t3code/port-the-hover-card-to-the-effect-sidebar"),
        CopyWithoutSegmentBreak({}),
      )
      .expectMount(Locator.attr("title", "t3-port-hover-card"), CopyWithoutSegmentBreak({}))
      .loaded("status", status(isRepo));
  });

const branchRow = Locator.text("t3code/port-the-hover-card-to-the-effect-sidebar");
const worktreeRow = Locator.text("t3-port-hover-card");

it.effect("the hover card shows a live checkout's branch and worktree, as apps/web", () =>
  Effect.gen(function* () {
    (yield* checkoutRows(true)).expect(branchRow).toExist().expect(worktreeRow).toExist();
  }),
);

it.effect("the hover card hides a checkout its live status says was removed, as apps/web", () =>
  Effect.gen(function* () {
    (yield* checkoutRows(false)).expect(branchRow).toBeAbsent().expect(worktreeRow).toBeAbsent();
  }),
);
