import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  type ProjectSearchContentsResult,
  type ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const searches = vi.hoisted(() => ({
  atoms: new Map<string, unknown>(),
  requested: [] as string[],
}));

vi.mock(import("./filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("./projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      searchEntries: ((target: { input: { query: string } }) => {
        searches.requested.push(target.input.query);
        return searches.atoms.get(target.input.query);
      }) as unknown as typeof actual.projectEnvironment.searchEntries,
    },
    projectContentSearch: ((target: { input: { query: string } }) => {
      searches.requested.push(target.input.query);
      return searches.atoms.get(target.input.query);
    }) as unknown as typeof actual.projectContentSearch,
  };
});

import { render } from "../../test/render";
import { useProjectContentSearch, useProjectPathSearch } from "./queries";

function setup() {
  searches.atoms.clear();
  searches.requested.length = 0;
  return AtomRegistry.make();
}

function searchAtom<A = ProjectSearchEntriesResult>(query: string) {
  const atom = Atom.make<AsyncResult.AsyncResult<A, Error>>(AsyncResult.initial(true)).pipe(
    Atom.keepAlive,
  );
  searches.atoms.set(query, atom);
  return atom;
}

function Entries({ query }: { query: string }) {
  const { entries, searchedTarget } = useProjectPathSearch(
    { environmentId: EnvironmentId.make("primary"), cwd: "/repo", query },
    20,
  );
  const paths = entries.length === 0 ? "none" : entries.map((entry) => entry.path).join(",");
  return <span>{`${searchedTarget.query}:${paths}`}</span>;
}

describe("useProjectPathSearch", () => {
  it("keeps the shown entries while a narrower search is pending", async () => {
    const registry = setup();
    const first = searchAtom("app");
    const narrower = searchAtom("appv");
    const ui = (query: string) => (
      <RegistryContext.Provider value={registry}>
        <Entries query={query} />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui("app"), { router: false });
    await vi.waitFor(() => expect(searches.requested).toContain("app"));
    registry.set(
      first,
      AsyncResult.success({
        entries: [
          { path: "src/app.ts", kind: "file" },
          { path: "src/appView.tsx", kind: "file" },
        ],
        truncated: false,
      } as ProjectSearchEntriesResult),
    );
    await expect.element(screen.getByText("app:src/app.ts,src/appView.tsx")).toBeInTheDocument();

    await screen.rerender(ui("appv"));
    await vi.waitFor(() => expect(searches.requested).toContain("appv"));
    // Kept entries still name the query they answered, so a stale pick is rejected.
    await expect.element(screen.getByText("app:src/app.ts,src/appView.tsx")).toBeInTheDocument();

    registry.set(
      narrower,
      AsyncResult.success({
        entries: [{ path: "src/appView.tsx", kind: "file" }],
        truncated: false,
      } as ProjectSearchEntriesResult),
    );
    await expect.element(screen.getByText("appv:src/appView.tsx")).toBeInTheDocument();
  });
});

function ContentMatches({ query }: { query: string }) {
  const { matches, isPending } = useProjectContentSearch({
    environmentId: EnvironmentId.make("primary"),
    cwd: "/repo",
    query,
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  });
  const paths = matches.length === 0 ? "none" : matches.map((match) => match.path).join(",");
  return <span>{`${isPending ? "pending" : "settled"}:${paths}`}</span>;
}

describe("useProjectContentSearch", () => {
  it("keeps the shown matches while a longer search is pending", async () => {
    const registry = setup();
    const first = searchAtom<ProjectSearchContentsResult>("todo");
    const longer = searchAtom<ProjectSearchContentsResult>("todo:");
    const ui = (query: string) => (
      <RegistryContext.Provider value={registry}>
        <ContentMatches query={query} />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui("todo"), { router: false });
    await vi.waitFor(() => expect(searches.requested).toContain("todo"));
    registry.set(
      first,
      AsyncResult.success({
        matches: [{ path: "src/app.ts", lineNumber: 1, lineContent: "// todo", matchRanges: [] }],
        truncated: false,
      }),
    );
    await expect.element(screen.getByText("settled:src/app.ts")).toBeInTheDocument();

    await screen.rerender(ui("todo:"));
    await vi.waitFor(() => expect(searches.requested).toContain("todo:"));
    await expect.element(screen.getByText("pending:src/app.ts")).toBeInTheDocument();

    registry.set(
      longer,
      AsyncResult.success({
        matches: [{ path: "src/b.ts", lineNumber: 2, lineContent: "// todo: b", matchRanges: [] }],
        truncated: false,
      }),
    );
    await expect.element(screen.getByText("settled:src/b.ts")).toBeInTheDocument();
  });
});
