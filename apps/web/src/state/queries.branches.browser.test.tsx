import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type VcsListRefsResult } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const pages = vi.hoisted(() => new Map<string, unknown>());
const pageKey = (query = "", cursor = 0) => JSON.stringify([query, cursor]);

vi.mock(import("./vcs"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      listRefs: ((target: { input: { query?: string; cursor?: number } }) =>
        pages.get(
          pageKey(target.input.query, target.input.cursor),
        )) as unknown as typeof actual.vcsEnvironment.listRefs,
    },
  };
});

import { render } from "../../test/render";
import { usePaginatedBranches } from "./queries";

const page = (names: ReadonlyArray<string>): VcsListRefsResult => ({
  refs: names.map((name) => ({ name, current: false, isDefault: false, worktreePath: null })),
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: names.length,
});

function pageAtom(query: string, cursor?: number) {
  const atom = Atom.make<AsyncResult.AsyncResult<VcsListRefsResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  pages.set(pageKey(query, cursor), atom);
  return atom;
}

function Refs({ query }: { query: string }) {
  const { refs, data, loadNext } = usePaginatedBranches({
    environmentId: EnvironmentId.make("primary"),
    cwd: "/repo",
    query,
  });
  return (
    <>
      <span>
        {data === null
          ? "loading"
          : refs.map((ref) => (ref.isRemote ? `${ref.name} remote` : ref.name)).join(",")}
      </span>
      <button type="button" onClick={loadNext}>
        Load more
      </button>
    </>
  );
}

describe("usePaginatedBranches", () => {
  it.each([false, true])(
    "keeps the local branch across pages (remote first: %s)",
    async (remoteFirst) => {
      const registry = AtomRegistry.make();
      const query = remoteFirst ? "remote-first" : "local-first";
      const first = pageAtom(query);
      const next = pageAtom(query, 1);
      const name = "origin/topic";
      const ref = { name, current: false, isDefault: false, worktreePath: null };
      registry.set(
        first,
        AsyncResult.success({
          ...page([name]),
          refs: [{ ...ref, isRemote: remoteFirst }],
          nextCursor: 1,
          totalCount: 3,
        }),
      );
      const last = page(["second-page"]);
      registry.set(
        next,
        AsyncResult.success({
          ...last,
          refs: [{ ...ref, ...(remoteFirst ? {} : { isRemote: true }) }, ...last.refs],
          totalCount: 3,
        }),
      );
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <Refs query={query} />
        </RegistryContext.Provider>,
        { router: false },
      );
      await expect
        .element(screen.getByText(remoteFirst ? `${name} remote` : name, { exact: true }))
        .toBeInTheDocument();
      await screen.getByRole("button", { name: "Load more" }).click();
      await expect
        .element(screen.getByText(`${name},second-page`, { exact: true }))
        .toBeInTheDocument();
    },
  );

  it("keeps the shown refs while a new search is pending", async () => {
    const registry = AtomRegistry.make();
    const all = pageAtom("");
    const filtered = pageAtom("ma");
    const ui = (query: string) => (
      <RegistryContext.Provider value={registry}>
        <Refs query={query} />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui(""), { router: false });
    registry.set(all, AsyncResult.success(page(["develop", "main"])));
    await expect.element(screen.getByText("develop,main")).toBeInTheDocument();

    await screen.rerender(ui("ma"));
    await expect.element(screen.getByText("develop,main")).toBeInTheDocument();

    registry.set(filtered, AsyncResult.success(page(["main"])));
    await expect.element(screen.getByText("main", { exact: true })).toBeInTheDocument();
  });
});
