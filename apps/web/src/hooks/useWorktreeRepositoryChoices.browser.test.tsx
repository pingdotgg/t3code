import type { WorkspaceFolder } from "@t3tools/contracts";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { useWorktreeRepositoryChoices } from "./useWorktreeRepositoryChoices";

const refresh = vi.fn();
let folders: ReadonlyArray<WorkspaceFolder> | null = null;

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({ data: folders === null ? null : { folders }, refresh }),
}));

const project = {
  id: ProjectId.make("project"),
  environmentId: EnvironmentId.make("environment"),
  workspaceRoot: "/work",
  trackedFolders: [{ name: "service", path: "/service" }],
};

function Probe(props: { revalidateOnReturn: boolean }) {
  const { choices } = useWorktreeRepositoryChoices({ ...project }, props);
  return <output>{choices === null ? "loading" : choices.length}</output>;
}

async function returnToWindow() {
  window.dispatchEvent(new FocusEvent("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  await act(() => vi.advanceTimersByTime(250));
}

it.each([
  ["before the first read answers", null],
  ["while the tracked folder is plain", [{ name: "service", path: "/service", state: "plain" }]],
  [
    "while the repository has no commit",
    [{ name: "service", path: "/service", state: "git", hasCommits: false }],
  ],
] as const)("re-reads the folders once per return %s", async (_label, listed) => {
  using _timers = fakeTimers({ now: 0 });
  folders = listed;
  refresh.mockClear();
  await using _screen = await render(<Probe revalidateOnReturn />, { router: false });
  expect(refresh).not.toHaveBeenCalled();

  await returnToWindow();
  expect(refresh).toHaveBeenCalledOnce();
});

it.each([
  ["a repository offers a worktree", true, [{ name: "service", path: "/service", state: "git" }]],
  ["the thread cannot change its workspace", false, null],
] as const)("leaves the folders alone once %s", async (_label, revalidateOnReturn, listed) => {
  using _timers = fakeTimers({ now: 0 });
  folders = listed;
  refresh.mockClear();
  await using _screen = await render(<Probe revalidateOnReturn={revalidateOnReturn} />, {
    router: false,
  });

  await returnToWindow();
  expect(refresh).not.toHaveBeenCalled();
});
