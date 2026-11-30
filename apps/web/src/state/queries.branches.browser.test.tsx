import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type VcsListRefsResult } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const pages = vi.hoisted(() => new Map<string, unknown>());

vi.mock(import("./vcs"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      listRefs: ((target: { input: { query?: string } }) =>
        pages.get(target.input.query ?? "")) as unknown as typeof actual.vcsEnvironment.listRefs,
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

function pageAtom(query: string) {
  const atom = Atom.make<AsyncResult.AsyncResult<VcsListRefsResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  pages.set(query, atom);
  return atom;
}

function Refs({ query }: { query: string }) {
  const { refs, data } = usePaginatedBranches({
    environmentId: EnvironmentId.make("primary"),
    cwd: "/repo",
    query,
  });
  return <span>{data === null ? "loading" : refs.map((ref) => ref.name).join(",")}</span>;
}

describe("usePaginatedBranches", () => {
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
