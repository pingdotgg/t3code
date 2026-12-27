import { GIT_HISTORY_METHODS, type EnvironmentId, type GitHistoryTarget } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import { invalidateCachedVcsRefs } from "./vcsRefInvalidation.ts";

export function createGitHistoryAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const revisions = Atom.family((_key: string) => Atom.make(0));
  const revision = (target: GitHistoryTarget & { environmentId: EnvironmentId }) =>
    revisions(JSON.stringify([target.environmentId, target.cwd]));
  const refreshTrigger = (target: { environmentId: EnvironmentId; input: GitHistoryTarget }) =>
    revision({ ...target.input, environmentId: target.environmentId });
  const bumpAndInvalidate = (
    target: { readonly environmentId: EnvironmentId; readonly input: GitHistoryTarget },
    registry: AtomRegistry.AtomRegistry,
  ) => {
    registry.update(
      revision({ environmentId: target.environmentId, cwd: target.input.cwd }),
      (n) => n + 1,
    );
    return invalidateCachedVcsRefs(registry, {
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    });
  };
  return {
    revision,
    repository: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "git-history:repository",
      tag: GIT_HISTORY_METHODS.repository,
      idleTtlMs: 0,
      refreshTrigger,
    }),
    log: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "git-history:log",
      tag: GIT_HISTORY_METHODS.log,
      idleTtlMs: 0,
      refreshTrigger,
    }),
    detail: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "git-history:detail",
      tag: GIT_HISTORY_METHODS.detail,
      idleTtlMs: 0,
      refreshTrigger,
    }),
    diff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "git-history:diff",
      tag: GIT_HISTORY_METHODS.diff,
      idleTtlMs: 0,
      refreshTrigger,
    }),
    fileContents: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "git-history:file-contents",
      tag: GIT_HISTORY_METHODS.fileContents,
      idleTtlMs: 0,
      refreshTrigger,
    }),
    workingTree: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "git-history:working-tree",
      tag: GIT_HISTORY_METHODS.workingTree,
      idleTtlMs: 0,
      refreshTrigger,
    }),
    stashFiles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "git-history:stash-files",
      tag: GIT_HISTORY_METHODS.stashFiles,
      idleTtlMs: 0,
      refreshTrigger,
    }),
    fetch: createEnvironmentRpcCommand(runtime, {
      label: "git-history:fetch",
      tag: GIT_HISTORY_METHODS.fetch,
      concurrency: {
        mode: "singleFlight",
        key: (target) =>
          JSON.stringify([target.environmentId, target.input.cwd, target.input.remote]),
      },
      onSettled: bumpAndInvalidate,
    }),
    mutate: createEnvironmentRpcCommand(runtime, {
      label: "git-history:mutate",
      tag: GIT_HISTORY_METHODS.mutate,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: bumpAndInvalidate,
    }),
    generateCommitMessage: createEnvironmentRpcCommand(runtime, {
      label: "git-history:generate-commit-message",
      tag: GIT_HISTORY_METHODS.generateCommitMessage,
      concurrency: {
        mode: "singleFlight",
        key: (target) => JSON.stringify([target.environmentId, target.input.cwd]),
      },
    }),
  };
}
