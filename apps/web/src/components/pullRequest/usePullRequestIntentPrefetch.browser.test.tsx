import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ reads: [] as Array<string>, mounted: new Set<string>() }));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const detail = Atom.family((key: string) =>
    Atom.make((get) => {
      state.reads.push(key);
      state.mounted.add(key);
      get.addFinalizer(() => state.mounted.delete(key));
    }).pipe(Atom.setIdleTTL(0)),
  );
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      detail: ((target: unknown) => detail(JSON.stringify(target))) as never,
      activity: ((target: unknown) => detail(JSON.stringify({ activity: target }))) as never,
    },
  };
});

import { act, fakeTimers, render } from "../../../test/render";
import { usePullRequestIntentPrefetch } from "./usePullRequestIntentPrefetch";

const environmentId = EnvironmentId.make("environment");
const row = {
  environmentId,
  projectId: ProjectId.make("project"),
  host: "GitHub.com",
  repository: "owner/repo",
  number: 7,
};

function Rows() {
  const prefetch = usePullRequestIntentPrefetch(() => true);
  return (
    <>
      <button type="button" onClick={() => prefetch(row)}>
        rest
      </button>
      <button type="button" onClick={() => prefetch(null)}>
        leave
      </button>
    </>
  );
}

it("reads only the panel's detail once intent rests on a row for 150 ms", async () => {
  state.reads = [];
  await using screen = await render(<Rows />, {
    // A bare hook probe; nothing here navigates.
    router: false,
  });
  using _timers = fakeTimers({ now: 0 });
  const rest = screen.getByRole("button", { name: "rest" }).element() as HTMLElement;
  const leave = screen.getByRole("button", { name: "leave" }).element() as HTMLElement;

  await act(() => {
    rest.click();
    leave.click();
  });
  await act(() => vi.advanceTimersByTime(1_000));
  expect(state.reads).toEqual([]);

  await act(() => rest.click());
  await act(() => vi.advanceTimersByTime(149));
  expect(state.reads).toEqual([]);
  await act(() => vi.advanceTimersByTime(1));
  // Query atoms key on JSON order: this is the order the PRs page panel reads.
  const reference = {
    projectId: row.projectId,
    repository: "owner/repo",
    number: 7,
    host: "github.com",
  };
  const expectedDetail = JSON.stringify({
    environmentId,
    input: { ...reference, allowStale: false },
  });
  expect(state.reads).toEqual([expectedDetail]);
  expect([...state.mounted]).toEqual([expectedDetail]);

  await act(() => leave.click());
  await act(() => vi.advanceTimersByTime(1_000));
  expect(state.reads).toEqual([expectedDetail]);
  expect([...state.mounted]).toEqual([]);
});
