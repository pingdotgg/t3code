import {
  Project,
  OrchestratorMcpFailure,
  ProjectId,
  ProjectFileSyncPeerInput,
  ProjectFileSyncPeerResult,
  type EnvironmentId,
  ProjectFileSyncStatus,
  type ProjectFileSyncChanges,
  type ProjectFileSyncContent,
  type ProjectFileSyncWrite,
  type ProjectFileSyncWriteResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Config from "../config.ts";
import * as Settings from "../serverSettings.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Projects from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as Files from "./ProjectFileSyncFiles.ts";
import { FileSyncError } from "./ProjectFileSyncFiles.ts";
import { planFileSync, portableSyncPath } from "./projectFileSyncPlan.ts";
import { forkParked } from "../serverActivation.ts";

export class ProjectFileSync extends Context.Service<
  ProjectFileSync,
  {
    readonly peer: (
      input: ProjectFileSyncPeerInput,
    ) => Effect.Effect<ProjectFileSyncPeerResult, FileSyncError>;
    readonly refresh: () => Effect.Effect<void, FileSyncError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly stream: Stream.Stream<{ readonly statuses: ReadonlyArray<ProjectFileSyncStatus> }>;
  }
>()("t3/project/ProjectFileSync") {}

const Baseline = Schema.Struct({
  remoteProjectId: ProjectId,
  localRoot: Schema.String,
  remoteRoot: Schema.String,
  hashes: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});
const ProjectPage = Schema.Struct({
  projects: Schema.Array(Project),
  nextCursor: Schema.NullOr(Schema.Number),
});
const decodeBaseline = Schema.decodeUnknownEffect(Schema.fromJsonString(Baseline));
const encodeBaseline = Schema.encodeEffect(Schema.fromJsonString(Baseline));
const encodeStatuses = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(ProjectFileSyncStatus)),
);
const isFileSyncError = Schema.is(FileSyncError);
const isPeerFailure = Schema.is(OrchestratorMcpFailure);
const limits = { runtimeMode: "full-access", interactionMode: "default" } as const;

const make = Effect.gen(function* () {
  const files = yield* Files.ProjectFileSyncFiles;
  const projects = yield* Projects.ProjectService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const settingsService = yield* Settings.ServerSettingsService;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* Config.ServerConfig;
  const digest = yield* Digest.Digest;
  const refreshLock = yield* Semaphore.make(1);
  const updates = yield* PubSub.sliding<{
    readonly statuses: ReadonlyArray<ProjectFileSyncStatus>;
  }>(1);
  const statuses = new Map<ProjectId, ProjectFileSyncStatus>();
  const remoteProjects = new Map<string, Project>();
  const inventories = new Map<
    string,
    { local: ProjectFileSyncChanges; remote: ProjectFileSyncChanges }
  >();
  const directory = path.join(config.stateDir, "project-file-sync");

  const publish = Effect.suspend(() =>
    PubSub.publish(updates, { statuses: [...statuses.values()] }),
  );
  const peer = Effect.fn("ProjectFileSync.peer")(function* (
    input: ProjectFileSyncPeerInput,
  ): Effect.fn.Return<ProjectFileSyncPeerResult, FileSyncError> {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError((cause) => new FileSyncError({ reason: "io", cause })),
    );
    if (
      !settings.linkedEnvironmentsEnabled ||
      settings.projectSettingsOverrides[input.projectId]?.fileSyncEnvironmentId
    ) {
      return yield* new FileSyncError({ reason: "configuration" });
    }
    const project = yield* projects
      .getById(input.projectId)
      .pipe(Effect.mapError((cause) => new FileSyncError({ reason: "io", cause })));
    if (Option.isNone(project)) return yield* new FileSyncError({ reason: "configuration" });
    const root = project.value.workspaceRoot;
    if (root !== input.workspaceRoot) return yield* new FileSyncError({ reason: "configuration" });
    switch (input.op) {
      case "changes":
        return { op: "changes", changes: yield* files.changes(root, input.cursor) };
      case "read":
        return {
          op: "read",
          files: yield* Effect.forEach(input.paths, (relative) => files.read(root, relative)),
        };
      case "write":
        return {
          op: "write",
          results: yield* Effect.forEach(input.files, (file) => files.write(root, file)),
        };
    }
  });

  const sync = Effect.fn("ProjectFileSync.sync")(function* (
    projectId: ProjectId,
    environmentId: EnvironmentId,
  ) {
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) return;
    const root = project.value.workspaceRoot;
    const identity = yield* identities.resolve(root);
    if (!identity) return yield* new FileSyncError({ reason: "ambiguous-project" });
    const pairKey = `${projectId}:${environmentId}`;
    let remote = remoteProjects.get(pairKey);
    if (!remote) {
      const matches: Array<Project> = [];
      let cursor: number | null = 0;
      do {
        const page: typeof ProjectPage.Type = yield* peers
          .call({
            environmentId,
            tool: "t3_project_list",
            arguments: { cursor, limit: 100 },
            limits,
            success: ProjectPage,
          })
          .pipe(Effect.timeout("30 seconds"));
        matches.push(
          ...page.projects.filter(
            (candidate) => candidate.repositoryIdentity?.canonicalKey === identity.canonicalKey,
          ),
        );
        cursor = page.nextCursor;
      } while (cursor !== null);
      if (matches.length !== 1) return yield* new FileSyncError({ reason: "ambiguous-project" });
      remote = matches[0]!;
      remoteProjects.set(pairKey, remote);
    }
    const key = Hex.encode(
      yield* digest.digest(
        Digest.sha256,
        new TextEncoder().encode(`${projectId}:${environmentId}`),
      ),
    );
    const baselinePath = path.join(directory, `${key}.json`);
    const previous = yield* fs.readFileString(baselinePath).pipe(
      Effect.flatMap(decodeBaseline),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    );
    if (
      previous &&
      (previous.remoteProjectId !== remote.id ||
        previous.localRoot !== root ||
        previous.remoteRoot !== remote.workspaceRoot)
    ) {
      return yield* new FileSyncError({ reason: "configuration" });
    }
    const base = new Map(Object.entries(previous?.hashes ?? {}));
    const call = (input: ProjectFileSyncPeerInput) =>
      peers
        .call({
          environmentId,
          tool: "t3_project_file_sync",
          arguments: { request: input },
          limits,
          success: ProjectFileSyncPeerResult,
        })
        .pipe(Effect.timeout("30 seconds"));
    const cached = inventories.get(pairKey);
    const remoteChanges = yield* call({
      op: "changes",
      projectId: remote.id,
      workspaceRoot: remote.workspaceRoot,
      cursor: cached?.remote.cursor ?? null,
    });
    if (remoteChanges.op !== "changes")
      return yield* new FileSyncError({ reason: "configuration" });
    const localUpdate = yield* files.changes(root, cached?.local.cursor ?? null);
    const localChanges = localUpdate.full ? localUpdate : cached!.local;
    const remoteInventory = remoteChanges.changes.full ? remoteChanges.changes : cached!.remote;
    inventories.set(pairKey, { local: localChanges, remote: remoteInventory });
    const inventory = (changes: ProjectFileSyncChanges) =>
      new Map(changes.entries.map((entry) => [entry.path, entry.hash]));
    const local = inventory(localChanges);
    const there = inventory(remoteInventory);
    const allPaths = new Set([...base.keys(), ...local.keys(), ...there.keys()]);
    const folded = new Map<string, string>();
    for (const relative of allPaths) {
      if (
        !portableSyncPath(relative) ||
        (folded.has(relative.toLowerCase()) && folded.get(relative.toLowerCase()) !== relative)
      ) {
        return yield* new FileSyncError({ reason: "inventory" });
      }
      folded.set(relative.toLowerCase(), relative);
    }
    const readRemote = Effect.fn("ProjectFileSync.readRemote")(function* (relative: string) {
      const result = yield* call({
        op: "read",
        projectId: remote.id,
        workspaceRoot: remote.workspaceRoot,
        paths: [relative],
      });
      if (result.op !== "read" || result.files.length !== 1)
        return yield* new FileSyncError({ reason: "configuration" });
      return result.files[0]!;
    });
    const writeRemote = Effect.fn("ProjectFileSync.writeRemote")(function* (
      file: ProjectFileSyncWrite,
    ) {
      const result = yield* call({
        op: "write",
        projectId: remote.id,
        workspaceRoot: remote.workspaceRoot,
        files: [file],
      });
      if (result.op !== "write" || result.results.length !== 1)
        return yield* new FileSyncError({ reason: "configuration" });
      return result.results[0]!;
    });
    const ensureApplied = (result: ProjectFileSyncWriteResult) =>
      result.applied ? Effect.void : Effect.fail(new FileSyncError({ reason: "changed" }));
    const ensureRead = (content: ProjectFileSyncContent, expected: string | null) =>
      content.hash === expected
        ? Effect.void
        : Effect.fail(new FileSyncError({ reason: "changed" }));
    const conflicts = [...(statuses.get(projectId)?.conflicts ?? [])];
    let changed = false;
    for (const relative of allPaths) {
      const localHash = local.has(relative)
        ? local.get(relative)!
        : (yield* files.read(root, relative)).hash;
      const remoteHash = there.has(relative)
        ? there.get(relative)!
        : (yield* readRemote(relative)).hash;
      const action = planFileSync(base.get(relative), localHash, remoteHash);
      if (action === "skip") continue;
      if (action === "equal") {
        if (localHash === null) base.delete(relative);
        else base.set(relative, localHash);
        continue;
      }
      if (!changed) {
        const current = statuses.get(projectId)!;
        statuses.set(projectId, { ...current, state: "syncing", message: null });
        yield* publish;
      }
      changed = true;
      const nowSettings = yield* settingsService.getSettings;
      if (
        !nowSettings.linkedEnvironmentsEnabled ||
        nowSettings.projectSettingsOverrides[projectId]?.fileSyncEnvironmentId !== environmentId
      )
        return;
      if (action === "conflict") {
        const content = yield* readRemote(relative);
        yield* ensureRead(content, remoteHash);
        // A content-derived name makes retries preserve the same remote version without duplicate copies.
        const copyPath = `${relative}.t3-conflict-${remoteHash ?? "deleted"}`;
        if (content.contentBase64 !== null) {
          const copy = yield* files.read(root, copyPath);
          if (copy.hash !== remoteHash) {
            if (copy.hash !== null) return yield* new FileSyncError({ reason: "changed" });
            yield* files
              .write(root, {
                path: copyPath,
                contentBase64: content.contentBase64,
                expectedHash: null,
              })
              .pipe(Effect.flatMap(ensureApplied));
          }
          const remoteCopy = yield* readRemote(copyPath);
          if (remoteCopy.hash !== remoteHash) {
            if (remoteCopy.hash !== null) return yield* new FileSyncError({ reason: "changed" });
            yield* writeRemote({
              path: copyPath,
              contentBase64: content.contentBase64,
              expectedHash: null,
            }).pipe(Effect.flatMap(ensureApplied));
          }
          base.set(copyPath, remoteHash);
        }
        conflicts.unshift({
          path: relative,
          copyPath: content.contentBase64 === null ? relative : copyPath,
          at: yield* DateTime.now,
        });
      }
      if (action === "push" || action === "conflict") {
        const content = yield* files.read(root, relative);
        yield* ensureRead(content, localHash);
        yield* writeRemote({
          path: relative,
          contentBase64: content.contentBase64,
          expectedHash: remoteHash,
        }).pipe(Effect.flatMap(ensureApplied));
        if (localHash === null) base.delete(relative);
        else base.set(relative, localHash);
      } else {
        const content = yield* readRemote(relative);
        yield* ensureRead(content, remoteHash);
        yield* files
          .write(root, {
            path: relative,
            contentBase64: content.contentBase64,
            expectedHash: localHash,
          })
          .pipe(Effect.flatMap(ensureApplied));
        if (remoteHash === null) base.delete(relative);
        else base.set(relative, remoteHash);
      }
    }
    if (changed || previous === null || localUpdate.full || remoteChanges.changes.full) {
      yield* fs.makeDirectory(directory, { recursive: true });
      const nextBaseline = {
        remoteProjectId: remote.id,
        localRoot: root,
        remoteRoot: remote.workspaceRoot,
        hashes: Object.fromEntries(base),
      };
      const encoded = yield* encodeBaseline(nextBaseline);
      yield* fs.writeFileString(`${baselinePath}.tmp`, encoded);
      yield* fs.rename(`${baselinePath}.tmp`, baselinePath);
    }
    const old = statuses.get(projectId)!;
    statuses.set(projectId, {
      ...old,
      state: "synced",
      message: null,
      lastSyncedAt: changed || old.lastSyncedAt === null ? yield* DateTime.now : old.lastSyncedAt,
      skipped: localChanges.skipped + remoteInventory.skipped,
      conflicts: conflicts.slice(0, 20),
    });
  });

  const tick = Effect.fn("ProjectFileSync.tick")(function* () {
    const before = yield* encodeStatuses([...statuses.values()]);
    const settings = yield* settingsService.getSettings;
    const enabled = new Map<ProjectId, EnvironmentId>();
    if (settings.linkedEnvironmentsEnabled) {
      for (const [projectId, overrides] of Object.entries(settings.projectSettingsOverrides)) {
        if (overrides.fileSyncEnvironmentId)
          enabled.set(ProjectId.make(projectId), overrides.fileSyncEnvironmentId);
      }
    }
    for (const projectId of statuses.keys())
      if (!enabled.has(projectId)) statuses.delete(projectId);
    for (const [projectId, environmentId] of enabled) {
      const link = yield* links.get(environmentId);
      const previousStatus = statuses.get(projectId);
      const old = previousStatus?.environmentId === environmentId ? previousStatus : undefined;
      statuses.set(projectId, {
        projectId,
        environmentId,
        environmentLabel: Option.isSome(link) ? link.value.label : environmentId,
        state: old?.state ?? "starting",
        message: null,
        lastSyncedAt: old?.lastSyncedAt ?? null,
        skipped: old?.skipped ?? 0,
        conflicts: old?.conflicts ?? [],
      });
      yield* sync(projectId, environmentId).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            remoteProjects.delete(`${projectId}:${environmentId}`);
            const current = statuses.get(projectId)!;
            statuses.set(projectId, {
              ...current,
              state: "error",
              message:
                isFileSyncError(error) || isPeerFailure(error)
                  ? error.message
                  : "Sync could not complete. Check both machines are running this build, the full-access link is active, and both project folders are writable.",
            });
          }),
        ),
      );
    }
    const after = yield* encodeStatuses([...statuses.values()]);
    if (after !== before) yield* publish;
  });
  const refresh = Effect.fn("ProjectFileSync.refresh")(
    () =>
      tick().pipe(
        Effect.mapError((cause) =>
          isFileSyncError(cause) ? cause : new FileSyncError({ reason: "io", cause }),
        ),
      ),
    refreshLock.withPermits(1),
  );
  let started = false;
  const start = Effect.fn("ProjectFileSync.start")(function* () {
    if (started) return;
    started = true;
    yield* forkParked(
      refresh().pipe(
        Effect.ignoreCause({ log: true }),
        Effect.andThen(Effect.sleep("2 seconds")),
        Effect.forever,
      ),
    );
  });
  const stream = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(updates);
      return Stream.concat(
        Stream.succeed({ statuses: [...statuses.values()] }),
        Stream.fromSubscription(subscription),
      );
    }),
  );
  return ProjectFileSync.of({
    peer,
    start,
    stream,
    refresh,
  });
});

export const layer = Layer.effect(ProjectFileSync, make);
