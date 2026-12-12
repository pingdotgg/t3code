import { EnvironmentId, ProjectId, ThreadId, type VcsStatusResult } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import { ThreadRowLeadingStatus } from "./ThreadStatusIndicators";

const environmentId = EnvironmentId.make("environment-test");
const projectId = ProjectId.make("project-test");

const state = vi.hoisted(() => ({
  linkedThreadIds: [] as Array<string>,
  linkedThreadQueries: 0,
}));

const gitStatus = {
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "staging",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: {
    number: 41,
    title: "Promote staging to main",
    url: "https://github.com/example/repo/pull/41",
    baseRef: "main",
    headRef: "staging",
    state: "open",
  },
} satisfies VcsStatusResult;

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (() => ({ workspaceRoot: "/repo" })) as never,
  useServerConfigs: (() =>
    new Map([
      [environmentId, { environment: { capabilities: { threadPullRequests: true } } }],
    ])) as never,
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((
    query: { readonly label?: readonly [string, ...Array<unknown>] } | null,
  ) => {
    const label = query?.label?.[0] ?? "";
    let data: unknown = null;
    if (label.startsWith("environment-data:vcs:status:")) data = gitStatus;
    if (label.startsWith("environment-data:pull-requests:linked-threads:")) {
      state.linkedThreadQueries += 1;
      data = {
        threads: state.linkedThreadIds.map((id) => ({
          id,
          projectId,
          title: id,
          archivedAt: null,
          settled: true,
        })),
      };
    }
    return { data, error: null, isPending: false, refresh: vi.fn() };
  }) as never,
}));

const prLabel = "PR #41 - Open: Promote staging to main";

function row(worktreePath: string | null) {
  return (
    <AppAtomRegistryProvider>
      <ThreadRowLeadingStatus
        thread={makeThreadFixture({
          environmentId,
          id: ThreadId.make("bystander-thread"),
          projectId,
          branch: "staging",
          worktreePath,
          linkedPullRequest: null,
          branchPullRequest: null,
          pullRequests: [],
        })}
      />
    </AppAtomRegistryProvider>
  );
}

it("hides the shared checkout's open branch PR from threads other than the one that linked it", async () => {
  state.linkedThreadIds = ["owner-thread"];
  await using screen = await render(row(null));
  await expect.poll(() => state.linkedThreadQueries).toBeGreaterThan(0);
  await expect.element(screen.getByLabelText(prLabel)).not.toBeInTheDocument();
});

it("still shows the shared checkout's open branch PR when no thread linked it", async () => {
  state.linkedThreadIds = [];
  await using screen = await render(row(null));
  await expect.element(screen.getByLabelText(prLabel)).toBeVisible();
});

it("still shows a worktree's open branch PR, whoever linked it", async () => {
  state.linkedThreadIds = ["owner-thread"];
  state.linkedThreadQueries = 0;
  await using screen = await render(row("/worktrees/bystander"));
  await expect.element(screen.getByLabelText(prLabel)).toBeVisible();
  expect(state.linkedThreadQueries).toBe(0);
});
