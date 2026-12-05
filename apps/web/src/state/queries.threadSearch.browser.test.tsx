import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type OrchestrationV2SearchThreadsResult } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const search = vi.hoisted(() => ({ atom: null as unknown, mounted: [] as string[] }));

vi.mock(import("./threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    olderSettledThreads: {
      ...actual.olderSettledThreads,
      olderSettledAtom: (() =>
        Atom.make({
          before: "2026-11-01T00:00:00.000Z",
        })) as unknown as typeof actual.olderSettledThreads.olderSettledAtom,
      searchAtom: (() => search.atom) as unknown as typeof actual.olderSettledThreads.searchAtom,
    },
    threadFamilies: {
      ...actual.threadFamilies,
      mountRows: (_registry: unknown, _environmentId: unknown, key: string) => {
        search.mounted.push(key);
        return () => {};
      },
    },
  };
});

import { render } from "../../test/render";
import { useThreadSearch } from "./queries";

it("stays pending until the rows it found are mounted", async () => {
  const registry = AtomRegistry.make();
  const atom = Atom.make<AsyncResult.AsyncResult<OrchestrationV2SearchThreadsResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  search.atom = atom;
  const settledBeforeMount: string[] = [];
  function Search() {
    const { isPending } = useThreadSearch([EnvironmentId.make("remote")], "older notes", {
      titlesOnly: true,
    });
    if (!isPending && search.mounted.length === 0) settledBeforeMount.push("settled");
    return <span>{isPending ? "pending" : "settled"}</span>;
  }
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <Search />
    </RegistryContext.Provider>,
    { router: false },
  );
  await expect.element(screen.getByText("pending")).toBeVisible();

  registry.set(
    atom,
    AsyncResult.success({
      matches: [],
      snapshotSequence: 1,
      threads: [{} as NonNullable<OrchestrationV2SearchThreadsResult["threads"]>[number]],
    }),
  );
  await expect.element(screen.getByText("settled")).toBeVisible();
  expect(search.mounted).toHaveLength(1);
  expect(settledBeforeMount).toEqual([]);
});
