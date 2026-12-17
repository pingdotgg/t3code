import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { makeWorktreeOwnershipReader } from "../../worktreeOwnership.ts";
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
        Layer.provide(HandoffGit.layer.pipe(Layer.provide(VcsProcess.layer))),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("uses the project worktree override for handoff imports and tracks ownership", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const settings = yield* ServerSettings.ServerSettingsService;
    const ownership = yield* makeWorktreeOwnershipReader;
    const projectId = ProjectId.make("project-handoff-override");
    const override = path.join(config.baseDir, "custom-handoff-worktrees");
    yield* settings.updateSettings({
      projectSettingsOverrides: { [projectId]: { worktreesDirectory: override } },
    });

    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");
    const bundlePath = path.join(config.attachmentsDir, `${attachmentId}.bundle`);
    yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fileSystem.writeFileString(bundlePath, "bundle");

    const commonDir = path.join(config.baseDir, "repo", ".git");
    const adminDir = path.join(commonDir, "worktrees", "handoff");
    yield* fileSystem.makeDirectory(adminDir, { recursive: true });
    yield* fileSystem.writeFileString(path.join(adminDir, "commondir"), "../..\n");

    const imported = yield* handoffs.applyBundle({
      projectId,
      repoRoot: path.join(config.baseDir, "repo"),
      handoffId: "handoff-1234",
      uploadOwner: "client:sender",
      fenced: false,
      bundle: { attachmentId, branch: "feature/handoff", tip: "abc", snapshot: "def" },
    });

    expect(path.dirname(imported.worktreePath)).toBe(override);
    expect(path.basename(imported.worktreePath)).toBe("feature-handoff");
    expect(yield* ownership.matches(imported.worktreePath, adminDir)).toBe(true);

    yield* imported.undo;
    expect(yield* ownership.read(imported.worktreePath)).toBeNull();
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(
          Layer.unwrap(
            Effect.gen(function* () {
              const fileSystem = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const config = yield* ServerConfig.ServerConfig;
              const adminDir = path.join(config.baseDir, "repo", ".git", "worktrees", "handoff");
              const apply: HandoffGit.HandoffGit["Service"]["apply"] = (input) =>
                Effect.gen(function* () {
                  yield* fileSystem.makeDirectory(input.worktreePath, { recursive: true });
                  yield* fileSystem.writeFileString(
                    path.join(input.worktreePath, ".git"),
                    `gitdir: ${adminDir}\n`,
                  );
                  return {
                    branch: input.branch,
                    undo: fileSystem
                      .remove(input.worktreePath, { recursive: true, force: true })
                      .pipe(Effect.ignore),
                  };
                }).pipe(Effect.orDie);
              return Layer.succeed(HandoffGit.HandoffGit, {
                apply,
              } as unknown as HandoffGit.HandoffGit["Service"]);
            }),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-override-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
