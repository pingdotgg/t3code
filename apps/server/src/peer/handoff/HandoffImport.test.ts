import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

const baseLayer = Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
  Layer.provideMerge(HandoffGit.layer.pipe(Layer.provideMerge(VcsProcess.layer))),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
  Layer.provideMerge(NodeServices.layer),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffImport.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.orDie,
  );

const makeScratchFolders = (
  fileSystem: FileSystem.FileSystem,
  destRoot: string,
  targetFolder: string,
  namedProjectsRoot: string,
) => {
  const scratchProjectId = ProjectId.make("project:scratch");
  return ManagedProjectFolders.ManagedProjectFolders.of({
    scratchRoot: Effect.succeedSome(destRoot),
    settledScratchRoot: Effect.succeedSome(destRoot),
    ensureScratchProject: Effect.succeed({ projectId: scratchProjectId }),
    isScratchProject: (id) => Effect.succeed(id === scratchProjectId),
    folderForThread: () =>
      fileSystem
        .makeDirectory(targetFolder, { recursive: true })
        .pipe(Effect.orDie, Effect.as(Option.some(targetFolder))),
    namedProjectsRoot,
    createNamedProject: () =>
      Effect.fail(
        new ManagedProjectFolders.NamedProjectCreateError({
          workspaceRoot: namedProjectsRoot,
          cause: new Error("not used in scratch import test"),
        }),
      ),
  });
};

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
  }).pipe(Effect.provide(baseLayer)),
);

it.effect("keeps scratch upload until committed so a retry succeeds", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-scratch-import-" });
    const sourceRoot = path.join(root, "src");
    const sourceFolder = path.join(sourceRoot, "notes");
    const destRoot = path.join(root, "dest");
    yield* fileSystem.makeDirectory(sourceFolder, { recursive: true });
    yield* fileSystem.makeDirectory(destRoot, { recursive: true });
    yield* fileSystem.writeFileString(path.join(sourceFolder, "hello.txt"), "hello world");

    const packed = yield* HandoffScratch.pack(sourceRoot, sourceFolder, root);
    const attachmentId = createPendingAttachmentId("tar");
    const uploadPath = path.join(config.attachmentsDir, `${attachmentId}.tar`);
    yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fileSystem.copyFile(packed.bundlePath, uploadPath);
    yield* owners.record(attachmentId, "client:sender");

    const targetFolder = path.join(destRoot, "imported");
    const folders = makeScratchFolders(
      fileSystem,
      destRoot,
      targetFolder,
      path.join(root, "named"),
    );

    const destination = yield* handoffs
      .destination(
        {
          source: {
            environmentId: EnvironmentId.make("env:sender"),
            threadId: ThreadId.make("thread:sender"),
            handoffId: "handoff-1",
          },
          scratch: attachmentId,
          title: "Scratch retry",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5",
          },
          messages: [],
        },
        "client:sender",
      )
      .pipe(Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders));

    const first = yield* destination.workspace!(ThreadId.make("thread:dest"));
    expect(yield* fileSystem.exists(uploadPath)).toBe(true);
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
    expect(yield* fileSystem.readFileString(path.join(first.worktreePath, "hello.txt"))).toBe(
      "hello world",
    );

    // Simulate a transient write failure: undo removes the unpacked folder, retry reuses upload.
    yield* first.undo;
    expect(yield* fileSystem.exists(first.worktreePath)).toBe(false);
    expect(yield* fileSystem.exists(uploadPath)).toBe(true);
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);

    const retried = yield* destination.workspace!(ThreadId.make("thread:dest"));
    expect(yield* fileSystem.readFileString(path.join(retried.worktreePath, "hello.txt"))).toBe(
      "hello world",
    );
    expect(yield* fileSystem.exists(uploadPath)).toBe(true);
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);

    yield* retried.commit ?? Effect.void;
    expect(yield* fileSystem.exists(uploadPath)).toBe(false);
    expect(owners.owns(attachmentId, "client:sender")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(baseLayer)),
);

it.effect("cleans up scratch upload when unpacking fails permanently", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-scratch-invalid-" });
    const destRoot = path.join(root, "dest");
    yield* fileSystem.makeDirectory(destRoot, { recursive: true });

    const attachmentId = createPendingAttachmentId("tar");
    const uploadPath = path.join(config.attachmentsDir, `${attachmentId}.tar`);
    yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fileSystem.writeFileString(uploadPath, "not a tar archive");
    yield* owners.record(attachmentId, "client:sender");

    const targetFolder = path.join(destRoot, "imported");
    const folders = makeScratchFolders(
      fileSystem,
      destRoot,
      targetFolder,
      path.join(root, "named"),
    );

    const destination = yield* handoffs
      .destination(
        {
          source: {
            environmentId: EnvironmentId.make("env:sender"),
            threadId: ThreadId.make("thread:sender"),
            handoffId: "handoff-bad",
          },
          scratch: attachmentId,
          title: "Bad scratch",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5",
          },
          messages: [],
        },
        "client:sender",
      )
      .pipe(Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders));

    const failure = yield* destination.workspace!(ThreadId.make("thread:dest")).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
    expect(yield* fileSystem.exists(uploadPath)).toBe(false);
    expect(owners.owns(attachmentId, "client:sender")).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(baseLayer)),
);

it.effect(
  "keeps bundle upload until committed so a retry succeeds, and cleans up on git failure",
  () =>
    Effect.gen(function* () {
      const handoffs = yield* HandoffImport.HandoffImport;
      const owners = yield* PendingUploadOwners.PendingUploadOwners;
      const git = yield* HandoffGit.HandoffGit;
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bundle-import-" });
      const origin = path.join(root, "origin.git");
      const seed = path.join(root, "seed");
      const laptop = path.join(root, "laptop");
      const box = path.join(root, "box");
      const outDir = path.join(root, "out");
      yield* fileSystem.makeDirectory(seed, { recursive: true });
      yield* fileSystem.makeDirectory(outDir, { recursive: true });
      yield* runGit(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
      yield* runGit(seed, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
      yield* runGit(seed, ["add", "."]);
      yield* runGit(seed, ["commit", "--quiet", "-m", "init"]);
      yield* runGit(seed, ["remote", "add", "origin", origin]);
      yield* runGit(seed, ["push", "--quiet", "origin", "main"]);
      yield* runGit(root, ["clone", "--quiet", origin, laptop]);
      yield* runGit(root, ["clone", "--quiet", origin, box]);
      yield* runGit(laptop, ["checkout", "--quiet", "-b", "feature"]);
      yield* fileSystem.writeFileString(path.join(laptop, "feature.txt"), "work");
      yield* runGit(laptop, ["add", "."]);
      yield* runGit(laptop, ["commit", "--quiet", "-m", "feature work"]);

      const packed = yield* git.pack({ cwd: laptop, handoffId: "handoff-1", outDir });
      const attachmentId = createPendingAttachmentId("bundle");
      const uploadPath = path.join(config.attachmentsDir, `${attachmentId}.bundle`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.copyFile(packed.bundlePath, uploadPath);
      yield* owners.record(attachmentId, "client:sender");

      const input = {
        projectId: ProjectId.make("project-1"),
        repoRoot: box,
        handoffId: "handoff-1",
        uploadOwner: "client:sender",
        fenced: false,
        bundle: {
          attachmentId,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        },
      };

      const first = yield* handoffs.applyBundle(input);
      expect(yield* fileSystem.exists(uploadPath)).toBe(true);
      expect(owners.owns(attachmentId, "client:sender")).toBe(true);
      expect(yield* fileSystem.readFileString(path.join(first.worktreePath, "feature.txt"))).toBe(
        "work",
      );

      yield* first.undo;
      expect(yield* fileSystem.exists(uploadPath)).toBe(true);
      expect(owners.owns(attachmentId, "client:sender")).toBe(true);

      const retried = yield* handoffs.applyBundle(input);
      expect(yield* fileSystem.readFileString(path.join(retried.worktreePath, "feature.txt"))).toBe(
        "work",
      );
      expect(yield* fileSystem.exists(uploadPath)).toBe(true);
      expect(owners.owns(attachmentId, "client:sender")).toBe(true);

      yield* retried.commit ?? Effect.void;
      expect(yield* fileSystem.exists(uploadPath)).toBe(false);
      expect(owners.owns(attachmentId, "client:sender")).toBe(false);
      yield* retried.undo;

      // Permanent git apply failure still cleans up the pending upload.
      const badId = createPendingAttachmentId("bundle");
      const badPath = path.join(config.attachmentsDir, `${badId}.bundle`);
      yield* fileSystem.writeFileString(badPath, "not a git bundle");
      yield* owners.record(badId, "client:sender");
      const failure = yield* handoffs
        .applyBundle({ ...input, bundle: { ...input.bundle, attachmentId: badId } })
        .pipe(Effect.flip);
      expect(failure.code).toBe("invalid_request");
      expect(yield* fileSystem.exists(badPath)).toBe(false);
      expect(owners.owns(badId, "client:sender")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(baseLayer)),
);
