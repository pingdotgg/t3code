import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { AsyncResult } from "effect/reactivity";
import { mSource } from "gt-i18n";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { sidebarProjectOf, sidebarThreadOf } from "../sidebar/sidebarLogic.ts";
import { palettePullRequestStatuses } from "./palettePullRequests.ts";

const url = "https://github.com/acme/api/pull/42";
const link = {
  host: "github.com",
  repository: "acme/api",
  number: 42,
  url,
  source: "agent" as const,
  linkedAt: "2026-11-26T01:00:00.000Z",
  snapshot: null,
  stack: null,
};
const thread = (id: string, fields: object = {}) =>
  sidebarThreadOf({
    id: ThreadId.make(id),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: ProjectId.make("proj-1"),
    title: id,
    status: "idle",
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: "feature",
    updatedAt: "2026-11-26T03:00:00.000Z",
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
    ...fields,
  });
const project = sidebarProjectOf({
  id: ProjectId.make("proj-1"),
  environmentId: LOCAL_ENVIRONMENT_ID,
  title: "api",
  workspaceRoot: "/repo/api",
  repositoryIdentity: null,
  defaultProvider: ProviderInstanceId.make("devReplay"),
  defaultModel: null,
});
const status = (cwd: string) => ({
  args: { environmentId: LOCAL_ENVIRONMENT_ID as EnvironmentId, cwd },
  result: AsyncResult.success({
    refName: "feature",
    pr: { number: 42, url, title: "Feature", state: "open" as const },
  } as never),
});

it("leaves a branch pull request another thread on the checkout linked to that thread, as apps/web (#57983)", () => {
  const owner = thread("owner", { pullRequests: [link] });
  const bystander = thread("bystander");
  const worktree = thread("worktree", { worktreePath: "/worktrees/feature" });
  const statusOf = palettePullRequestStatuses({
    projects: [project],
    threads: [owner, bystander, worktree],
    configs: [],
    livePullRequestOf: () => null,
    gitStatuses: [status("/repo/api"), status("/worktrees/feature")],
    m: mSource,
  });
  assert.strictEqual(statusOf(bystander), null);
  assert.notStrictEqual(statusOf(worktree), null);
});

it("keeps the branch pull request while no other thread links it", () => {
  const bystander = thread("bystander");
  const statusOf = palettePullRequestStatuses({
    projects: [project],
    threads: [bystander, thread("stacked", { pullRequests: [{ ...link, source: "stack" }] })],
    configs: [],
    livePullRequestOf: () => null,
    gitStatuses: [status("/repo/api")],
    m: mSource,
  });
  assert.notStrictEqual(statusOf(bystander), null);
});
