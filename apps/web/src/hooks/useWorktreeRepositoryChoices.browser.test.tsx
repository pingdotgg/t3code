import type { EnvironmentProject } from "@t2code/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t2code/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  folders: [
    { path: "/work/repo", name: "repo", state: "git", hasCommits: false },
  ] as ReadonlyArray<{ path: string; name: string; state: string; hasCommits: boolean }>,
  refreshes: 0,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { folders: state.folders },
    error: null,
    isPending: false,
    refresh: () => {
      state.refreshes += 1;
    },
  })) as never,
}));

import { act, fakeTimers, render } from "../../test/render";
import { useWorktreeRepositoryChoices } from "./useWorktreeRepositoryChoices";

const project = {
  id: ProjectId.make("project"),
  environmentId: EnvironmentId.make("environment"),
  workspaceRoot: "/work",
  trackedFolders: [{ path: "/work", name: "work" }],
} satisfies Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot" | "trackedFolders">;

const UNCOMMITTED = [{ path: "/work/repo", name: "repo", state: "git", hasCommits: false }];

function setup() {
  state.folders = UNCOMMITTED;
  state.refreshes = 0;
}

function Probe(props: { readonly revalidateOnReturn?: boolean }) {
  const { choices, tracksGitRepositories } = useWorktreeRepositoryChoices(
    project,
    props.revalidateOnReturn ? { revalidateOnReturn: true } : undefined,
  );
  return (
    <p>
      {choices?.length ?? "loading"} {String(tracksGitRepositories)}
    </p>
  );
}

it("reads the folders again when the user returns while no repository has a commit", async () => {
  setup();
  await using screen = await render(<Probe revalidateOnReturn />);
  expect(screen.container.textContent).toBe("0 true");
  using _timers = fakeTimers({ now: 0 });
  expect(state.refreshes).toBe(0);

  await act(() => window.dispatchEvent(new FocusEvent("focus")));
  expect(state.refreshes).toBe(0);
  // A tab return fires both focus and visibilitychange; one read serves both.
  await act(() => vi.advanceTimersByTime(250));
  expect(state.refreshes).toBe(1);
});

it("leaves the read to the first answer once a repository offers a worktree", async () => {
  setup();
  state.folders = [{ ...UNCOMMITTED[0]!, hasCommits: true }];
  await using screen = await render(<Probe revalidateOnReturn />);
  expect(screen.container.textContent).toBe("1 true");
  using _timers = fakeTimers({ now: 0 });
  await act(() => window.dispatchEvent(new FocusEvent("focus")));
  await act(() => vi.advanceTimersByTime(250));
  expect(state.refreshes).toBe(0);
});

it("skips the return read without revalidateOnReturn", async () => {
  setup();
  await using screen = await render(<Probe />);
  expect(screen.container.textContent).toBe("0 true");
  using _timers = fakeTimers({ now: 0 });
  await act(() => window.dispatchEvent(new FocusEvent("focus")));
  await act(() => vi.advanceTimersByTime(250));
  expect(state.refreshes).toBe(0);
});
