import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";

const state = vi.hoisted(() => ({
  preview: vi.fn(),
  openLink: vi.fn(),
  projects: undefined as ReadonlyArray<unknown> | undefined,
  threadShells: undefined as
    | Readonly<Record<string, { projectId: string; worktreePath: string | null }>>
    | undefined,
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.preview }));
vi.mock("../browser/useOpenLink", () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("local"),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readProjects: () => state.projects ?? [project],
  useProjects: () => [project],
  readProject: () => project,
  readThreadShell: (ref: ScopedThreadRef) =>
    state.threadShells?.[scopedThreadKey(ref)] ?? { projectId: "project", worktreePath: null },
}));
vi.mock("../state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("../state/server")>()),
    environmentServerConfigsAtom: Atom.make(new Map([["local", {}]])),
  };
});

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { useRightPanelStore } from "../rightPanelStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { useOpenChangeRequestLink } from "./openPullRequestLink";

const environmentId = EnvironmentId.make("local");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread"));
const project = {
  id: "project",
  environmentId,
  workspaceRoot: "/repo",
  repositoryIdentity: {
    provider: "github",
    canonicalKey: "github.com/effect-ts/effect",
    displayName: "Effect-TS/effect",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/Effect-TS/effect.git",
    },
  },
};
const commitUrl = `https://github.com/Effect-TS/effect/commit/${"a".repeat(40)}?plain=1#diff-original`;
const pullRequestUrl = "https://github.com/Effect-TS/effect/pull/86";

function CommitLink({
  url = commitUrl,
  targetRef = threadRef,
}: {
  url?: string;
  targetRef?: ScopedThreadRef;
}) {
  const open = useOpenChangeRequestLink(targetRef);
  return (
    <a href={url} onClick={(event) => open(event, url)}>
      Commit
    </a>
  );
}

function ThreadPullRequestLink() {
  const open = useOpenChangeRequestLink(threadRef);
  return (
    <a href={pullRequestUrl} onClick={(event) => open(event, pullRequestUrl)}>
      Pull request
    </a>
  );
}

function setup() {
  state.projects = undefined;
  state.threadShells = undefined;
  state.preview.mockReset().mockResolvedValue(AsyncResult.success({ sources: [] }));
  state.openLink.mockReset().mockResolvedValue(undefined);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    pullRequestLinksOpenInApp: true,
    browserLinkTarget: "system",
  });
  useDiffPanelStore.setState({
    byThreadKey: {},
    gitRepositoryPathByThreadKey: {},
    branchBaseRefByThreadKey: {},
  });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
}

it.each(
  [false, true].flatMap((diffOpen) =>
    ["child", "parent", "default"].map((repository) => ({ diffOpen, repository })),
  ),
)(
  "opens a linked parent commit with $repository selected and diffOpen=$diffOpen",
  async ({ diffOpen, repository }) => {
    setup();
    if (repository !== "default")
      useDiffPanelStore
        .getState()
        .selectGitRepository(threadRef, repository === "child" ? "/repo/auth" : "/repo");
    const expectedBase = repository === "child" ? null : "origin/develop";
    useDiffPanelStore
      .getState()
      .selectBranchBaseRef(
        threadRef,
        repository === "child" ? "child-only-branch" : "origin/develop",
      );
    if (diffOpen) useRightPanelStore.getState().open(threadRef, "diff");
    const sha = "a".repeat(40);
    state.preview.mockResolvedValue(
      AsyncResult.success({ sources: [{ kind: "commit", headRef: sha }] }),
    );
    await using screen = await render(
      <AppAtomRegistryProvider>
        <CommitLink />
      </AppAtomRegistryProvider>,
    );
    await screen.getByRole("link", { name: "Commit" }).click();
    await vi.waitFor(() =>
      expect(useDiffPanelStore.getState().byThreadKey).toEqual({
        [scopedThreadKey(threadRef)]: { kind: "commit", sha, baseRef: expectedBase },
      }),
    );
    expect(
      useDiffPanelStore.getState().gitRepositoryPathByThreadKey[scopedThreadKey(threadRef)],
    ).toBe(repository === "parent" ? "/repo" : undefined);
    useDiffPanelStore.getState().selectGitScope(threadRef, "branch");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]).toEqual({
      kind: "branch",
      baseRef: expectedBase,
    });
  },
);
it("opens an available commit in the closed Diff pane without the pane resetting it", async () => {
  setup();
  const sha = "a".repeat(40);
  state.preview.mockResolvedValue(
    AsyncResult.success({ sources: [{ kind: "commit", headRef: sha }] }),
  );
  await using screen = await render(
    <AppAtomRegistryProvider>
      <CommitLink />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("link", { name: "Commit" }).click();
  await vi.waitFor(() =>
    expect(useDiffPanelStore.getState().byThreadKey).toEqual({
      [scopedThreadKey(threadRef)]: { kind: "commit", sha, baseRef: null },
    }),
  );
});

it("opens a thread's pull request beside it when its project is a folder with no remote", async () => {
  setup();
  state.projects = [{ ...project, repositoryIdentity: null }];
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ThreadPullRequestLink />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("link", { name: "Pull request" }).click();
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]).toMatchObject({
    isOpen: true,
    surfaces: [{ kind: "pull-request", projectId: "project", number: 86 }],
  });
  expect(state.openLink).not.toHaveBeenCalled();
});
