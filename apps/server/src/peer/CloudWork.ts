import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";
import * as PeerUpload from "./PeerUpload.ts";

export type SentWork = NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;

/**
 * A checkout as it is now, unpushed commits and uncommitted edits included, sent ahead of a
 * task that runs in a cloud. Without it a subagent there would work on the pushed code.
 */
export class CloudWork extends Context.Service<
  CloudWork,
  {
    readonly send: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      environmentId: EnvironmentId,
      cwd: string,
    ) => Effect.Effect<SentWork, OrchestratorMcpFailure>;
  }
>()("t3/peer/CloudWork") {}

const make = Effect.gen(function* () {
  const git = yield* HandoffGit.HandoffGit;
  const uploads = yield* PeerUpload.PeerUpload;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;

  const send: CloudWork["Service"]["send"] = Effect.fn("CloudWork.send")(
    function* (scope, environmentId, cwd) {
      const outDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-cloud-work-" });
      const packed = yield* git.pack({ cwd, handoffId: yield* random.uuidV4(), outDir });
      const file = PeerUpload.bundleFile(packed);
      const attachmentId = yield* uploads.send(scope, environmentId, {
        ...file,
        name: `work-${file.name}`,
      });
      return {
        attachmentId,
        branch: packed.branch as SentWork["branch"],
        tip: packed.tip,
        snapshot: packed.snapshot,
      };
    },
    Effect.scoped,
    Effect.mapError((cause) =>
      cause._tag === "OrchestratorMcpFailure"
        ? cause
        : new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `This checkout's current work could not be sent there. ${cause.message}`,
          }),
    ),
  );

  return CloudWork.of({ send });
});

export const layer = Layer.effect(CloudWork, make);
