import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { ProjectId, type ProjectCloneSnapshot, WS_METHODS } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as FilesApiFixtures from "../../services/FilesApi.test-fixtures.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import * as T3RpcFixtures from "../../services/T3Rpc.test-fixtures.ts";
import { finishClone, withDecodedBom } from "./AddProjectToMachineDialog.ts";

it("a copied file keeps the UTF-8 byte-order mark its read decoded away", () => {
  assert.strictEqual(withDecodedBom({ contents: "FOO=bar\n", byteLength: 11 }), "﻿FOO=bar\n");
  assert.strictEqual(withDecodedBom({ contents: "FOO=bar\n", byteLength: 8 }), "FOO=bar\n");
  assert.strictEqual(withDecodedBom({ contents: "KEY=é€\n", byteLength: 10 }), "KEY=é€\n");
});

it.effect("retrying a failed clone waits for the new clone, as apps/web (#51655)", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-reused");
    const snapshot = (
      phase: ProjectCloneSnapshot["phase"],
      startedAt: string,
      sequence: number,
    ): ProjectCloneSnapshot => ({
      projectId,
      remoteUrl: "https://github.com/acme/repo.git",
      destinationPath: "/work/repo",
      repository: null,
      phase,
      stage: "connecting",
      percent: null,
      detail: null,
      error: phase === "failed" ? "Authentication failed" : null,
      startedAt,
      endedAt: null,
      sequence,
    });
    const earlier = snapshot("failed", "2026-12-09T10:00:00.000Z", 7);
    const client = {
      [WS_METHODS.subscribeProjectClones]: () =>
        Stream.make(
          [earlier],
          [snapshot("running", "2026-12-09T10:05:00.000Z", 8)],
          [snapshot("done", "2026-12-09T10:05:00.000Z", 9)],
        ),
    } as unknown as WsRpcProtocolClient;
    const rpc = Layer.effect(
      T3Rpc.T3Rpc,
      Effect.map(T3Rpc.T3Rpc, (service) => ({ ...service, follow: (run) => run(client) })),
    ).pipe(Layer.provide(T3RpcFixtures.layerUnavailable));
    const finish = (earlierStart: string | undefined, stopOnFailure: boolean) =>
      finishClone({
        projectId,
        cwd: "/work/repo",
        subdirectory: "",
        reads: [],
        earlierStart,
        stopOnFailure,
      }).pipe(Effect.provide([rpc, FilesApiFixtures.layerMemory]));

    assert.deepStrictEqual(yield* finish(earlier.startedAt, true), {
      _tag: "Copied",
      failures: [],
    });
    assert.deepStrictEqual(yield* finish(undefined, true), {
      _tag: "CloneFailed",
      message: "Authentication failed",
    });
    // A copy that leaves with its page waits past a failure, which the composer offers to retry.
    assert.deepStrictEqual(yield* finish(undefined, false), { _tag: "Copied", failures: [] });
  }),
);
