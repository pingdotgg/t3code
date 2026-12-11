import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(Layer.mock(HandoffGit.HandoffGit)({})),
        Layer.provide(
          Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
            scratchRoot: Effect.succeedNone,
            settledScratchRoot: Effect.succeedNone,
            ensureScratchProject: Effect.die("Unexpected scratch project creation"),
            isScratchProject: () => Effect.succeed(false),
            folderForThread: () => Effect.succeedNone,
            namedProjectsRoot: "/unused",
            createNamedProject: () => Effect.die("Unexpected project creation"),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
