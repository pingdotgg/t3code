import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ThreadId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  scopes: new Map<string, Set<string>>(),
  requests: [] as { action: string; environmentId: string | null }[],
  resolutionReads: [] as string[],
}));

vi.mock("react", () => ({ useCallback: (callback: unknown) => callback }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ operation: null, error: null, isRunning: false }),
}));
vi.mock("../rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("../components/sourceControlAppAccessToast", () => ({
  suggestAppAccessForRemote: () => Promise.resolve(),
}));
vi.mock("./session", () => ({
  useEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
}));
vi.mock("./query", () => ({ useEnvironmentQuery: () => ({ refresh: () => {} }) }));
vi.mock("./use-atom-command", () => ({
  useAtomCommand:
    (command: { action: string; environmentId?: string }) =>
    async (input: { environmentId?: string }) => {
      state.requests.push({
        action: command.action,
        environmentId: input.environmentId ?? command.environmentId ?? null,
      });
      return AsyncResult.success({});
    },
}));
vi.mock("./vcs", () => ({
  vcsEnvironment: { init: { action: "init" }, pull: { action: "pull" } },
  vcsActionManager: {
    stateAtom: () => "state",
    resetError: () => {},
    track: (_registry: unknown, _target: unknown, _input: unknown, execute: () => unknown) =>
      execute(),
    runStackedAction: (scope: { environmentId: string }) => ({ action: "stack", ...scope }),
  },
}));
vi.mock("./sourceControl", () => ({
  sourceControlEnvironment: { publishRepository: { action: "publish" } },
}));
vi.mock("./git", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  // Like an environment query: a cache that outlives its readers behind a per-mount wrapper.
  const cache = Atom.family((reference: string) =>
    Atom.readable(() => {
      state.resolutionReads.push(reference);
      return AsyncResult.success({ pullRequest: { number: Number(reference) } });
    }).pipe(Atom.keepAlive),
  );
  const query = Atom.family((reference: string) =>
    Atom.transform(cache(reference), (get) => get(cache(reference)), {
      initialValueTarget: cache(reference),
    }),
  );
  return {
    gitEnvironment: {
      preparePullRequestThread: { action: "prepare" },
      pullRequestResolution: (target: { input: { reference: string } }) =>
        query(target.input.reference),
    },
  };
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { gitEnvironment } from "./git";
import {
  readCachedPullRequestResolution,
  useGitStackedAction,
  usePreparePullRequestThreadAction,
  useSourceControlPublishRepositoryAction,
  useVcsInitAction,
  useVcsPullAction,
} from "./sourceControlActions";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const scope = { environmentId: secondary, cwd: "/repo" };
const threadId = ThreadId.make("thread");
const cases = [
  {
    name: "init",
    create: () => {
      const action = useVcsInitAction(scope);
      return { isAllowed: action.isAllowed, run: () => action.run() };
    },
  },
  {
    name: "pull",
    create: () => {
      const action = useVcsPullAction(scope);
      return { isAllowed: action.isAllowed, run: () => action.run() };
    },
  },
  {
    name: "stack",
    create: () => {
      const action = useGitStackedAction(scope);
      return {
        isAllowed: action.isAllowed,
        run: () => action.run({ actionId: "action", action: "commit" }),
      };
    },
  },
  {
    name: "publish",
    create: () => {
      const action = useSourceControlPublishRepositoryAction(scope);
      return {
        isAllowed: action.isAllowed,
        run: () =>
          action.run({
            provider: SourceControlProviderKind.make("github"),
            repository: "owner/repo",
            visibility: "private",
            remoteName: "origin",
            protocol: "ssh",
          }),
      };
    },
  },
  {
    name: "prepare",
    create: () => {
      const action = usePreparePullRequestThreadAction(scope);
      return {
        isAllowed: action.isAllowed,
        run: () => action.run({ reference: "1", mode: "local" }),
      };
    },
  },
] as const;

beforeEach(() => {
  state.scopes = new Map([
    [primary, new Set([AuthSourceControlWriteScope, AuthOrchestrationOperateScope])],
    [secondary, new Set<string>()],
  ]);
  state.requests = [];
});

describe("source control callback grants", () => {
  it.each(cases)("$name uses the selected environment's permission", async ({ create }) => {
    const action = create();
    expect(action.isAllowed).toBe(false);
    expect((await action.run())._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
  });
});

describe("pull request worktree attachment permission", () => {
  it.each([
    ["local", threadId, false, true],
    ["worktree", undefined, false, true],
    ["worktree", threadId, false, false],
    ["worktree", threadId, true, true],
  ] as const)(
    "mode %s / thread %s / task grant %s",
    async (mode, attachedThreadId, operate, allowed) => {
      state.scopes.get(secondary)!.add(AuthSourceControlWriteScope);
      if (operate) state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      const result = await usePreparePullRequestThreadAction(scope).run({
        reference: "1",
        mode,
        ...(attachedThreadId !== undefined ? { threadId: attachedThreadId } : {}),
      });
      expect(result._tag).toBe(allowed ? "Success" : "Failure");
      expect(state.requests).toHaveLength(allowed ? 1 : 0);
      if (result._tag === "Failure") {
        expect(Cause.squash(result.cause)).toMatchObject({
          requiredScope: AuthOrchestrationOperateScope,
        });
      }
    },
  );

  it("still requires source-control permission when the task grant is present", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    const result = await usePreparePullRequestThreadAction(scope).run({
      reference: "1",
      mode: "worktree",
      threadId,
    });
    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
  });
});

describe("readCachedPullRequestResolution", () => {
  it("returns a cached resolution without starting a query", () => {
    const target = (reference: string) => ({ environmentId: primary, cwd: "/repo", reference });
    expect(readCachedPullRequestResolution(target("1"))).toBeNull();
    expect(state.resolutionReads).toEqual([]);

    const query = gitEnvironment.pullRequestResolution({
      environmentId: primary,
      input: { cwd: "/repo", reference: "123" },
    });
    // Once its last reader unmounts, a query keeps only its cache node.
    appAtomRegistry.get(query.initialValueTarget ?? query);
    expect(readCachedPullRequestResolution(target("123"))?.pullRequest.number).toBe(123);
    expect(state.resolutionReads).toEqual(["123"]);
  });
});
