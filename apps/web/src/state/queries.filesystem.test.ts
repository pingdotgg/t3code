import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult, VcsRef } from "@t3tools/contracts/git";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  sessionError: null as string | null,
  sessionWaiting: false,
  phase: "connected" as "connected" | "offline",
  sessionAtom: {},
  searchAtom: {},
  searchRequests: vi.fn(),
  contentAtom: {},
  contentRequests: vi.fn(),
  contentError: null as string | null,
  contentData: {
    matches: [{ path: "src/index.ts", lineNumber: 3, lineContent: "a match", matchRanges: [] }],
    truncated: false,
  },
  listRefs: vi.fn(),
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useMemo: <A>(factory: () => A) => factory(),
  useState: <A>(value: A) => [value, vi.fn()],
}));
vi.mock("./session", () => ({
  environmentSession: { sessionStateAtom: () => state.sessionAtom },
}));
vi.mock("./presentation", () => ({
  useEnvironmentConnection: () => ({
    isReady: true,
    connection: { phase: state.phase, error: null },
  }),
}));
vi.mock("./projects", () => ({
  projectEnvironment: {
    searchEntries: (target: unknown) => {
      state.searchRequests(target);
      return state.searchAtom;
    },
  },
  projectContentSearch: (target: unknown) => {
    state.contentRequests(target);
    return state.contentAtom;
  },
}));
vi.mock("../rpc/atomRegistry", async () => {
  const AtomRegistry = await import("effect/reactivity/AtomRegistry");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./threads", () => ({ useEnvironmentThread: vi.fn() }));
vi.mock("./vcs", () => ({
  vcsEnvironment: {
    listRefs: (target: unknown) => state.listRefs(target),
  },
}));
vi.mock("./query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data:
      atom === state.sessionAtom
        ? state.session
        : atom === state.searchAtom
          ? { entries: [{ path: "src/index.ts", kind: "file" }] }
          : atom === state.contentAtom
            ? state.contentData
            : null,
    error:
      atom === state.sessionAtom
        ? state.sessionError
        : atom === state.contentAtom
          ? state.contentError
          : null,
    isPending:
      atom === state.sessionAtom &&
      (state.sessionWaiting || (state.session === null && state.sessionError === null)),
    refresh: vi.fn(),
  }),
}));

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readInitialBranchRefs, useComposerPathSearch, useProjectContentSearch } from "./queries";

const target = {
  environmentId: EnvironmentId.make("test-environment"),
  cwd: "/repo",
  query: "src",
};

beforeEach(() => {
  state.session = null;
  state.sessionError = null;
  state.sessionWaiting = false;
  state.phase = "connected";
  state.searchRequests.mockClear();
  state.contentRequests.mockClear();
  state.contentError = null;
  state.listRefs.mockReset();
});

const contentTarget = {
  ...target,
  query: " a match ",
  caseSensitive: true,
  wholeWord: true,
  useRegex: false,
};

it.each([{ query: "src", expected: "src" }])(
  "bounds the path search request while preserving query identity: $query",
  ({ query, expected }) => {
    state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
    const result = useComposerPathSearch({ ...target, query: ` ${query} ` });

    expect(state.searchRequests).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { cwd: target.cwd, query: expected, limit: 80 },
    });
    expect(result.searchedTarget).toMatchObject({ ...target, query });
    expect(result.searchedQuery).toBe(query);
    expect(result.isPending).toBe(false);
  },
);

it("shows content-search denial before typing and never issues an unauthorized request", () => {
  state.session = { authenticated: true, scopes: [] };
  for (const query of ["", contentTarget.query]) {
    const result = useProjectContentSearch({ ...contentTarget, query });
    expect(state.contentRequests).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      canReadFiles: false,
      isCheckingAccess: false,
      matches: [],
      error: "This connection cannot search host files.",
      isPending: false,
    });
  }
  expect(state.contentRequests).not.toHaveBeenCalled();
});

it("keeps confirmed content access during revalidation and drops results when it is revoked", () => {
  state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
  state.sessionWaiting = true;
  expect(useProjectContentSearch(contentTarget)).toMatchObject({
    matches: state.contentData.matches,
    isPending: false,
  });

  state.contentRequests.mockClear();
  state.sessionWaiting = false;
  state.session = { authenticated: true, scopes: [] };
  const result = useProjectContentSearch(contentTarget);
  expect(state.contentRequests).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    canReadFiles: false,
    matches: [],
    error: "This connection cannot search host files.",
    isPending: false,
  });
  expect(state.contentRequests).not.toHaveBeenCalled();
});

it("fails closed after a session check fails, even with a cached grant and matches", () => {
  state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
  state.sessionError = "The session has expired.";
  const result = useProjectContentSearch(contentTarget);
  expect(state.contentRequests).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    canReadFiles: false,
    matches: [],
    error: state.sessionError,
    isPending: false,
  });
  expect(state.contentRequests).not.toHaveBeenCalled();
});

const listRefsPage = (refs: ReadonlyArray<VcsRef>): VcsListRefsResult => ({
  refs,
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: refs.length,
});

it("waits for retry recovery when readInitialBranchRefs sees an uncached transient failure", async () => {
  const recoveredRef: VcsRef = {
    name: "main",
    current: true,
    isDefault: true,
    worktreePath: null,
  };
  const pageAtom = Atom.make<AsyncResult.AsyncResult<VcsListRefsResult, Error>>(
    AsyncResult.failure<VcsListRefsResult, Error>(
      Cause.fail(new Error("transient listRefs failure")),
    ),
  );
  state.listRefs.mockReturnValue(pageAtom);

  let settled = false;
  const pending = readInitialBranchRefs(target.environmentId, target.cwd).then((refs) => {
    settled = true;
    return refs;
  });

  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);

  appAtomRegistry.set(
    pageAtom,
    AsyncResult.failure<VcsListRefsResult, Error>(Cause.fail(new Error("second retry failure"))),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);

  appAtomRegistry.set(pageAtom, AsyncResult.success(listRefsPage([recoveredRef])));
  await expect(pending).resolves.toEqual([recoveredRef]);
});

it("returns cached refs from previousSuccess when readInitialBranchRefs sees a refresh failure", async () => {
  const cachedRef: VcsRef = {
    name: "trunk",
    current: true,
    isDefault: true,
    worktreePath: null,
  };
  const pageAtom = Atom.make<AsyncResult.AsyncResult<VcsListRefsResult, Error>>(
    AsyncResult.failureWithPrevious(Cause.fail(new Error("refresh failed")), {
      previous: Option.some(AsyncResult.success(listRefsPage([cachedRef]))),
    }),
  );
  state.listRefs.mockReturnValue(pageAtom);

  await expect(readInitialBranchRefs(target.environmentId, target.cwd)).resolves.toEqual([
    cachedRef,
  ]);
});
