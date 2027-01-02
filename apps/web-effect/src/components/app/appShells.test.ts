import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import { assert, describe, it } from "@effect/vitest";
import * as Function from "effect/Function";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type * as Component from "effect/ui/Component";
import { projectShellSnapshot } from "../../model.ts";
import type { LiveShells } from "../../queries/LiveShells.ts";
import { shellsBootstrapped, shellsOf } from "./appShells.ts";

describe("App shells", () => {
  it("say the workspace is loaded only once every environment loaded or stopped trying, as apps/web (#51977)", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const entry = (environmentId: EnvironmentId, phase: string, attempt = 0) => ({
      environmentId,
      label: environmentId,
      primary: environmentId === local,
      phase,
      error: null,
      address: null,
      attempt,
    });
    const loaded = Object.assign(
      [
        {
          args: { environmentId: local },
          result: AsyncResult.success({ projects: [], threads: [] }),
          patched: false,
        },
      ],
      { get: () => Option.none() },
    );
    const bootstrapped = (
      environments: ReadonlyArray<ReturnType<typeof entry>>,
      environmentsReady = true,
    ) => shellsBootstrapped(loaded, { environments, environmentsReady });

    assert.isFalse(bootstrapped([], false));
    // The catalog can list a remote before it discovers the primary.
    assert.isFalse(bootstrapped([entry(remote, "offline")]));
    // A remote reads as available until its supervisor publishes.
    assert.isFalse(bootstrapped([entry(local, "connected"), entry(remote, "available")]));
    assert.isFalse(bootstrapped([entry(local, "connected"), entry(remote, "connecting")]));
    assert.isFalse(bootstrapped([entry(local, "connected"), entry(remote, "backoff", 1)]));
    assert.isTrue(bootstrapped([entry(local, "connected"), entry(remote, "offline")]));
    assert.isTrue(bootstrapped([entry(local, "connected"), entry(remote, "backoff", 3)]));
  });

  it("count older settled tasks delegated from a machine this client lacks, and page them, as apps/web (#71166)", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const far = EnvironmentId.make("far");
    const projectId = ProjectId.make("proj-1");
    const entry = (environmentId: EnvironmentId, enabled = true) => ({
      environmentId,
      label: environmentId,
      primary: environmentId === local,
      phase: "connected",
      error: null,
      address: null,
      enabled,
    });
    const shell = (
      hiddenTags: ReadonlyArray<string> | null = null,
    ): Component.KeyedResults<typeof LiveShells> =>
      Object.assign(
        [
          Function.identity<Component.KeyedResults<typeof LiveShells>[number]>({
            args: { environmentId: local },
            result: AsyncResult.success({
              ...projectShellSnapshot(local, {
                schemaVersion: 1,
                snapshotSequence: 1,
                projects: [],
                threads: [],
                archivedThreads: [],
                olderSettled: {
                  before: "2026-11-20T00:00:00.000Z",
                  asOfSequence: 1,
                  counts: [{ projectId, count: 2 }],
                  // Tasks from a machine this client has list under their parents there.
                  delegatedCounts: [
                    { environmentId: far, projectId, count: 3 },
                    { environmentId: remote, projectId, count: 4 },
                  ],
                },
              }),
              ...(hiddenTags === null ? {} : { hiddenThreadIds: new Set() }),
            }),
            patched: false,
          }),
        ],
        { get: () => Option.none() },
      );
    const cut = shellsOf(shell(), [entry(local), entry(remote)]).olderSettled;
    assert.strictEqual(cut?.count, 5);
    assert.deepStrictEqual(cut?.byProject, {
      [projectKey({ environmentId: local, projectId })]: 5,
    });
    assert.deepStrictEqual(cut?.delegatedFrom, [far]);
    // A machine switched off lists its tasks here too.
    assert.strictEqual(
      shellsOf(shell(), [entry(local), entry(remote, false)]).olderSettled?.count,
      9,
    );
    // A tag filter hides every such task.
    assert.strictEqual(shellsOf(shell([]), [entry(local), entry(remote)]).olderSettled?.count, 2);
  });
});
