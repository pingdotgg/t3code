import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type PullRequestRef, type PullRequestStack } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { useEnvironmentQuery } from "./query";
import { usePullRequestStack } from "./usePullRequestStack";

type StackResult = AsyncResult.AsyncResult<PullRequestStack, unknown>;

const mocks = vi.hoisted(() => ({ stackAtom: null as unknown }));

vi.mock(import("./pullRequests"), async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const stackAtom = Atom.make<StackResult>(AsyncResult.initial(true)).pipe(Atom.keepAlive);
  const answered = Atom.make(true);
  mocks.stackAtom = stackAtom;
  return {
    pullRequestStackAtom: Object.assign(() => stackAtom, { answered: () => answered }),
  } as never;
});

vi.mock(import("./threads"), async () => {
  const { Atom } = await import("effect/reactivity");
  const noThreads = Atom.make([]);
  return { environmentThreadShells: { environmentThreadsAtom: () => noThreads } } as never;
});

const environmentId = EnvironmentId.make("environment-1");
const reference = { repository: "acme/app", number: 2 } as PullRequestRef;
const stack = {
  id: "stack-1",
  number: 1,
  url: "https://example.test/stack/1",
  base: "main",
  layers: [],
} as unknown as PullRequestStack;

function StackReader() {
  const view = usePullRequestStack(environmentId, reference);
  return (
    <span>
      {[
        view.isPending ? "pending" : "settled",
        view.isSuccess ? "success" : "no answer",
        view.data === null ? "no stack" : "stack",
        view.error ?? "no error",
        view.dataUpdatedAt,
      ].join(" / ")}
    </span>
  );
}

describe("usePullRequestStack", () => {
  it("keeps the query's fields through a pending request and a failed refresh", async () => {
    const stackAtom = mocks.stackAtom as Atom.Writable<StackResult>;
    const registry = AtomRegistry.make();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <StackReader />
      </RegistryContext.Provider>,
      { router: false },
    );
    await expect
      .element(screen.getByText("pending / no answer / no stack / no error / 0"))
      .toBeInTheDocument();

    const answer = AsyncResult.success<PullRequestStack, unknown>(stack, { timestamp: 7 });
    await act(() => registry.set(stackAtom, answer));
    await expect
      .element(screen.getByText("settled / success / stack / no error / 7"))
      .toBeInTheDocument();

    await act(() =>
      registry.set(
        stackAtom,
        AsyncResult.failure(Cause.fail(new Error("Host unavailable.")), {
          previousSuccess: Option.some(answer),
        }),
      ),
    );
    await expect
      .element(screen.getByText("settled / no answer / stack / Host unavailable. / 7"))
      .toBeInTheDocument();
  });
});

describe("useEnvironmentQuery", () => {
  it("re-renders a reader only for the fields it read", async () => {
    const query = Atom.make<AsyncResult.AsyncResult<string, unknown>>(
      AsyncResult.success("one", { timestamp: 1 }),
    ).pipe(Atom.keepAlive);
    const registry = AtomRegistry.make();
    const renders = { data: 0, pending: 0 };
    let latest: ReturnType<typeof useEnvironmentQuery<string, unknown>> | null = null;
    function DataReader() {
      const view = useEnvironmentQuery(query);
      latest = view;
      renders.data += 1;
      return <span>data {view.data}</span>;
    }
    function PendingReader() {
      const view = useEnvironmentQuery(query);
      renders.pending += 1;
      return <span>{view.isPending ? "refreshing" : "idle"}</span>;
    }
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <DataReader />
        <PendingReader />
      </RegistryContext.Provider>,
      { router: false },
    );
    await expect.element(screen.getByText("idle")).toBeInTheDocument();
    const before = { ...renders };

    await act(() => registry.set(query, AsyncResult.success("one", { timestamp: 1, waiting: true })));
    await expect.element(screen.getByText("refreshing")).toBeInTheDocument();
    expect(renders.data).toBe(before.data);
    // A handler reading a field the render did not read sees the current result.
    expect(latest!.isPending).toBe(true);

    await act(() => registry.set(query, AsyncResult.success("one", { timestamp: 2 })));
    await expect.element(screen.getByText("idle")).toBeInTheDocument();
    // The handler's read above subscribed the reader to isPending.
    expect(renders.data).toBe(before.data + 1);
    expect(renders.pending).toBe(before.pending + 2);

    await act(() => registry.set(query, AsyncResult.success("two", { timestamp: 3 })));
    await expect.element(screen.getByText("data two")).toBeInTheDocument();
  });
});
