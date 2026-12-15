// The receiving half of a move whose repository this environment does not have yet: find the
// project, adopt a clone already in place, or clone it, without ever touching what was here.
import {
  CommandId,
  OrchestratorMcpFailure,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  type OrchestratorMcpProjectCloneForMoveInput,
  type OrchestratorMcpProjectCloneForMoveResult,
  type Project,
  ProjectId,
} from "@t3tools/contracts";
import {
  cloneBaseDirectory,
  cloneUrlDestinationPath,
  isSafeAutoCloneUrl,
  normalizeRepositorySubdirectory,
  remoteUrlPort,
  repositorySubdirectory,
  withoutRemoteUrlCredentials,
} from "@t3tools/shared/cloneUrl";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectService from "./ProjectService.ts";

type Input = OrchestratorMcpProjectCloneForMoveInput & {
  readonly remoteUrl: string;
  readonly canonicalKey: string;
  readonly title: string;
};
type Result = OrchestratorMcpProjectCloneForMoveResult;

/** How long one ask waits on a clone. T3 Connect drops a request idle for about 100 s. */
export class CloneWait extends Context.Reference<Duration.Input>(
  "t3/project/HandoffProjectProvisioning/CloneWait",
  { defaultValue: () => Duration.seconds(30) },
) {}

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** This side could not answer now; asking again may. A clone that ended answers `failed`. */
const unavailable = (cause: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: cause.message });

interface Destination {
  readonly remoteUrl: string;
  /** "" for the repository root. */
  readonly subdirectory: string;
  readonly repositoryRoot: string;
  readonly workspaceRoot: string;
}

const samePath = (a: string, b: string) =>
  normalizeProjectPathForComparison(a) === normalizeProjectPathForComparison(b);

/** `path` with symlinks in its existing part resolved, so containment is checked on disk. */
const physicalPath = Effect.fn("HandoffProjectProvisioning.physicalPath")(function* (
  target: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const missing: Array<string> = [];
  let existing = target;
  while (!(yield* fileSystem.exists(existing).pipe(Effect.orElseSucceed(() => false)))) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  const real = yield* fileSystem.realPath(existing).pipe(Effect.orElseSucceed(() => existing));
  return path.join(real, ...missing);
});

/** Where this environment's settings put a clone of `remoteUrl`, checked but not touched. */
const destinationOf = Effect.fn("HandoffProjectProvisioning.destination")(function* (
  input: Pick<Input, "remoteUrl" | "subdirectory">,
) {
  const path = yield* Path.Path;
  if (!isSafeAutoCloneUrl(input.remoteUrl)) {
    return yield* refused(
      "This repository address cannot be cloned automatically. Only https:// and ssh:// addresses without credentials can.",
    );
  }
  const subdirectory =
    input.subdirectory === undefined ? "" : normalizeRepositorySubdirectory(input.subdirectory);
  if (subdirectory === null) {
    return yield* refused("The project's folder in its repository is not a plain relative path.");
  }
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(unavailable),
  );
  const base = cloneBaseDirectory(settings.addProjectBaseDirectory);
  if (base === null) {
    return yield* refused(
      "The base folder for new projects here is relative or a whole disk. Set an absolute folder in Settings first.",
    );
  }
  const folder = cloneUrlDestinationPath(input.remoteUrl, settings.ghqCloneLayout);
  if (folder === null) {
    return yield* refused("This repository's name does not make a usable folder name here.");
  }
  const baseDirectory = path.resolve(expandHomePath(base, yield* HostProcess.HomeDirectory));
  const repositoryRoot = path.resolve(baseDirectory, ...folder.split("/"));
  const realBase = yield* physicalPath(baseDirectory);
  const realRoot = yield* physicalPath(repositoryRoot);
  if (realRoot === realBase || !isWithinRoot(path, realRoot, realBase)) {
    return yield* refused(`A clone would land outside ${baseDirectory}.`);
  }
  return {
    remoteUrl: input.remoteUrl,
    subdirectory,
    repositoryRoot,
    workspaceRoot:
      subdirectory === "" ? repositoryRoot : path.join(repositoryRoot, ...subdirectory.split("/")),
  } satisfies Destination;
});

const listProjects = Effect.fn("HandoffProjectProvisioning.listProjects")(function* () {
  const projects = yield* ProjectService.ProjectService;
  const listed: Array<Project> = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: {
      readonly projects: ReadonlyArray<Project>;
      readonly nextCursor: number | null;
    } = yield* projects.listPage({ cursor, limit: 100 }).pipe(Effect.mapError(unavailable));
    listed.push(...page.projects);
    cursor = page.nextCursor;
  }
  return listed;
});

/**
 * The project here with this repository, preferring a fork's exact origin and folder. A fork
 * checkout keys by its `upstream` and names the fork as its origin, so either may match, each
 * only at the port asked for: keys leave ports out.
 */
const matchingProject = Effect.fn("HandoffProjectProvisioning.matchingProject")(function* (
  input: Pick<Input, "canonicalKey" | "originKey" | "remoteUrl">,
  subdirectory: string,
  listed: ReadonlyArray<Project>,
) {
  const port = remoteUrlPort(input.remoteUrl);
  const matches = listed.filter(({ repositoryIdentity: identity }) =>
    identity == null
      ? false
      : (identity.canonicalKey === input.canonicalKey &&
          remoteUrlPort(identity.locator.remoteUrl) === port) ||
        (identity.origin?.canonicalKey === input.canonicalKey &&
          remoteUrlPort(identity.origin.remoteUrl ?? "") === port),
  );
  if (matches.length <= 1) return matches[0];
  const own = input.originKey ?? input.canonicalKey;
  const exact = yield* Effect.filter(matches, (project) =>
    Effect.gen(function* () {
      const identity = project.repositoryIdentity!;
      if (
        (identity.origin?.canonicalKey ?? identity.canonicalKey) !== own ||
        identity.rootPath === undefined
      )
        return false;
      const root = yield* physicalPath(identity.rootPath);
      const folder = yield* physicalPath(project.workspaceRoot);
      return repositorySubdirectory(root, folder) === subdirectory;
    }),
  );
  if (exact.length === 1) return exact[0];
  return yield* refused(
    `Several projects here have this repository: ${matches.map((project) => project.title).join(", ")}. Pick one of them for the move.`,
  );
});

const git = (cwd: string, args: ReadonlyArray<string>) =>
  GitVcsDriver.GitVcsDriver.pipe(
    Effect.flatMap((driver) =>
      driver.execute({
        operation: "HandoffProjectProvisioning.inspect",
        cwd,
        args: [...args],
        allowNonZeroExit: true,
        timeoutMs: 15_000,
      }),
    ),
    Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
    Effect.orElseSucceed(() => null),
  );

const occupiedMessage = (root: string) =>
  `${root} already exists here and is not a clone of this repository. Move it aside, or add the project there yourself.`;

/** What is in the folder a clone would go to; `occupied` when it cannot be read as a folder. */
const folderState = Effect.fn("HandoffProjectProvisioning.folderState")(function* (root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(root).pipe(Effect.result);
  if (info._tag === "Failure") {
    return info.failure.reason._tag === "NotFound" ? ("missing" as const) : ("occupied" as const);
  }
  if (info.success.type !== "Directory") return "occupied" as const;
  const entries = yield* fileSystem.readDirectory(root).pipe(Effect.option);
  if (Option.isNone(entries)) return "occupied" as const;
  return entries.value.length === 0 ? ("empty" as const) : ("filled" as const);
});
type FolderState = Effect.Success<ReturnType<typeof folderState>>;

interface Checkout {
  readonly canonicalKey: string;
  readonly remoteUrl: string;
  readonly repositoryRoot: string;
  /** "" for the repository root. */
  readonly subdirectory: string;
}

/**
 * Why the folder at `repositoryRoot` is not a checkout of this repository, at its port, with a
 * commit and the folder asked for; null when it is one.
 */
const checkoutProblem = Effect.fn("HandoffProjectProvisioning.checkoutProblem")(function* (
  checkout: Checkout,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = checkout.repositoryRoot;
  const occupied = occupiedMessage(root);
  const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
  const top = yield* git(root, ["rev-parse", "--show-toplevel"]);
  const realTop =
    top === null ? null : yield* fileSystem.realPath(top).pipe(Effect.orElseSucceed(() => top));
  if (realTop !== realRoot) return occupied;
  if ((yield* git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])) === null) {
    return `${root} is a Git repository without a commit yet.`;
  }
  // One of its remotes must be this repository, at the same port: a port is part of where a
  // repository lives, though its key may leave it out.
  const remotes = (yield* git(root, ["config", "--get-regexp", "^remote\\..*\\.url$"])) ?? "";
  const same = remotes.split("\n").some((line) => {
    const url = withoutRemoteUrlCredentials(line.slice(line.indexOf(" ") + 1).trim());
    return (
      url.length > 0 &&
      sourceControlDefinitions.repositoryKeyFromRemote(url) === checkout.canonicalKey &&
      remoteUrlPort(url) === remoteUrlPort(checkout.remoteUrl)
    );
  });
  if (!same) return occupied;
  if (
    checkout.subdirectory !== "" &&
    (yield* ProjectService.checkoutSubdirectory(root, checkout.subdirectory)) === null
  ) {
    return `The clone at ${root} has no folder ${checkout.subdirectory}.`;
  }
  return null;
});

/**
 * What the destination folder allows: a clone into a missing or empty folder, or adopting a
 * checkout of this repository already there. Anything else is refused, and nothing changes.
 */
const folderAction = Effect.fn("HandoffProjectProvisioning.folderAction")(function* (
  input: Pick<Input, "canonicalKey">,
  destination: Destination,
  state: FolderState,
) {
  if (state === "missing" || state === "empty") return "clone" as const;
  const problem =
    state === "occupied"
      ? occupiedMessage(destination.repositoryRoot)
      : yield* checkoutProblem({ ...destination, canonicalKey: input.canonicalKey });
  if (problem !== null) return yield* refused(problem);
  return "adopt" as const;
});

/**
 * A clone started for a move, recorded until it lands or is removed. A restart forgets the
 * clone but not its placeholder project, nor git's staging folder beside the destination, and
 * this is how a move knows that project and that folder were a move's.
 */
const UnfinishedClone = Schema.fromJsonString(
  Schema.Struct({
    projectId: ProjectId,
    handoffId: Schema.String,
    remoteUrl: Schema.String,
    repositoryRoot: Schema.String,
    workspaceRoot: Schema.String,
    /** The `.t3-clone-*` folder git writes into, once there is one. */
    stagingPath: Schema.optional(Schema.String),
  }),
);
type UnfinishedClone = typeof UnfinishedClone.Type;
const encodeUnfinished = Schema.encodeEffect(UnfinishedClone);
const decodeUnfinished = Schema.decodeEffect(UnfinishedClone);

const unfinishedFolder = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return (yield* Path.Path).join(stateDir, "handoff-clones");
});

const unfinishedFile = (projectId: ProjectId) =>
  Effect.all([unfinishedFolder, Path.Path]).pipe(
    Effect.map(([folder, path]) => path.join(folder, `${projectId}.json`)),
  );

/** Replaced whole: a crash as staging is noted must not lose what the record already said. */
const recordUnfinished = Effect.fn("HandoffProjectProvisioning.recordUnfinished")(function* (
  record: UnfinishedClone,
) {
  yield* writeFileStringAtomically({
    filePath: yield* unfinishedFile(record.projectId),
    contents: yield* encodeUnfinished(record),
  });
}, Effect.mapError(unavailable));

const forgetUnfinished = (projectId: ProjectId) =>
  Effect.all([FileSystem.FileSystem, unfinishedFile(projectId)]).pipe(
    Effect.flatMap(([fileSystem, file]) => fileSystem.remove(file, { force: true })),
  );

const readUnfinished = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* unfinishedFolder;
  const names = yield* fileSystem.readDirectory(folder).pipe(Effect.orElseSucceed(() => []));
  const records = yield* Effect.forEach(names, (name) =>
    fileSystem
      .readFileString(path.join(folder, name))
      .pipe(Effect.flatMap(decodeUnfinished), Effect.option),
  );
  return records.flatMap((record) => Option.toArray(record));
});

/** The folder a record's project was for, below its repository root: "" for the root. */
const recordSubdirectory = (record: UnfinishedClone) =>
  repositorySubdirectory(record.repositoryRoot, record.workspaceRoot);

/**
 * Removes the staging folder git was writing `record`'s clone into, which only that clone used:
 * only a `.t3-clone-*` folder beside the clone's own folder, as cloning makes it.
 */
const reclaimStaging = Effect.fn("HandoffProjectProvisioning.reclaimStaging")(function* (
  record: UnfinishedClone,
) {
  const staging = record.stagingPath;
  if (staging === undefined) return;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    !path.isAbsolute(staging) ||
    !path.basename(staging).startsWith(".t3-clone-") ||
    !samePath(path.dirname(staging), path.dirname(record.repositoryRoot))
  ) {
    return;
  }
  yield* fileSystem
    .remove(staging, { recursive: true, force: true })
    .pipe(Effect.mapError(unavailable));
});

/** Forgets a record once nothing of its clone is left to stand for. */
const forgetRecord = (record: UnfinishedClone) =>
  reclaimStaging(record).pipe(
    Effect.andThen(forgetUnfinished(record.projectId)),
    Effect.ignoreCause({ log: true }),
  );

/**
 * Whether `project` is still the placeholder `record`'s clone registered: at the folder that
 * clone was for. One moved elsewhere since is someone's project, and no record of it.
 */
const isPlaceholder = Effect.fn("HandoffProjectProvisioning.isPlaceholder")(function* (
  record: UnfinishedClone,
  project: Pick<Project, "id" | "workspaceRoot">,
) {
  if (project.id !== record.projectId) return false;
  const folder = yield* physicalPath(project.workspaceRoot);
  return (
    folder === (yield* physicalPath(record.repositoryRoot)) ||
    folder === (yield* physicalPath(record.workspaceRoot))
  );
});

/**
 * Where a restart left `record`'s clone. Clones stage beside their folder, so it holds nothing
 * (`unlanded`), a whole checkout of the record's repository and folder (`landed`), or someone's
 * files (`blocked`). `stale` when the placeholder project is gone or moved elsewhere.
 */
const classifyUnfinished = Effect.fn("HandoffProjectProvisioning.classifyUnfinished")(function* (
  record: UnfinishedClone,
  project: Pick<Project, "id" | "workspaceRoot"> | undefined,
) {
  if (project === undefined || !(yield* isPlaceholder(record, project))) {
    return { kind: "stale" } as const;
  }
  const state = yield* folderState(record.repositoryRoot);
  if (state === "missing" || state === "empty") return { kind: "unlanded" } as const;
  const canonicalKey = sourceControlDefinitions.repositoryKeyFromRemote(record.remoteUrl);
  const subdirectory = recordSubdirectory(record);
  const landed =
    state === "filled" &&
    canonicalKey !== null &&
    subdirectory !== null &&
    (yield* checkoutProblem({
      canonicalKey,
      remoteUrl: record.remoteUrl,
      repositoryRoot: record.repositoryRoot,
      subdirectory,
    })) === null;
  if (!landed) return { kind: "blocked" } as const;
  const settled =
    (yield* physicalPath(project.workspaceRoot)) === (yield* physicalPath(record.workspaceRoot));
  return { kind: "landed", settled } as const;
});
type UnfinishedState = Effect.Success<ReturnType<typeof classifyUnfinished>>;

/** Whether a move may take the project `state` leaves standing as its own. */
const standsAsProject = (state: UnfinishedState) =>
  state.kind === "stale" || (state.kind === "landed" && state.settled);

/**
 * Projects a restart left standing for a move's clone that no move may take from the project
 * list: one whose clone never landed, whose folder holds something else, or whose checkout
 * landed before the project opened at its folder. A move finds those through provisioning.
 */
export const unfinishedProjectIds = Effect.fn("HandoffProjectProvisioning.unfinishedProjectIds")(
  function* (projects: ReadonlyArray<Pick<Project, "id" | "workspaceRoot">>) {
    const ids = new Set<ProjectId>();
    for (const record of yield* readUnfinished) {
      const project = projects.find((candidate) => candidate.id === record.projectId);
      if (project === undefined) continue;
      if (!standsAsProject(yield* classifyUnfinished(record, project))) ids.add(project.id);
    }
    return ids;
  },
);

/** Records of clones into `destination` that no clone here runs for any more. */
const unfinishedAt = Effect.fn("HandoffProjectProvisioning.unfinishedAt")(function* (
  destination: Destination,
) {
  const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  return yield* Effect.filter(yield* readUnfinished, (record) =>
    samePath(record.repositoryRoot, destination.repositoryRoot)
      ? tracker.get(record.projectId).pipe(Effect.map((clone) => clone === null))
      : Effect.succeed(false),
  );
});

interface Unfinished {
  readonly record: UnfinishedClone;
  readonly state: UnfinishedState;
}

type Plan = (
  | {
      readonly action: "existing";
      readonly project: Project;
      readonly subdirectory: string;
      /** A clone a restart cut short after it landed, whose project settled at its folder. */
      readonly resume?: UnfinishedClone;
    }
  | {
      readonly action: "adopt";
      /** A clone a restart cut short after it landed, whose project still has to settle. */
      readonly resume?: UnfinishedClone;
    }
  | { readonly action: "clone"; readonly resume?: undefined }
) & {
  /** Records of clones a restart cut short into this folder, and where each stands. */
  readonly unfinished: ReadonlyArray<Unfinished>;
};

/** What a move here would do, as preview shows and ensure checks before changing anything. */
const planFor = Effect.fn("HandoffProjectProvisioning.plan")(function* (
  input: Input,
  destination: Destination,
) {
  const all = yield* listProjects();
  const unfinished: ReadonlyArray<Unfinished> = yield* Effect.forEach(
    yield* unfinishedAt(destination),
    (record) =>
      classifyUnfinished(
        record,
        all.find((project) => project.id === record.projectId),
      ).pipe(Effect.map((state) => ({ record, state }))),
  );
  const landed = unfinished.find(({ state }) => state.kind === "landed");
  if (landed !== undefined) {
    const { record } = landed;
    if (
      sourceControlDefinitions.repositoryKeyFromRemote(record.remoteUrl) !== input.canonicalKey ||
      remoteUrlPort(record.remoteUrl) !== remoteUrlPort(destination.remoteUrl)
    ) {
      return yield* refused(occupiedMessage(destination.repositoryRoot));
    }
    const recordSub = recordSubdirectory(record) ?? "";
    if (recordSub === destination.subdirectory) {
      // The move's clone landed before a restart: its project is this move's, at its folder.
      // Until it opens there, it is a checkout to adopt, which settles that project.
      if (landed.state.kind === "landed" && !landed.state.settled) {
        return { action: "adopt", resume: record, unfinished } satisfies Plan;
      }
      const project = all.find((candidate) => candidate.id === record.projectId)!;
      return {
        action: "existing",
        project,
        subdirectory: recordSub,
        resume: record,
        unfinished,
      } satisfies Plan;
    }
    // Another subdirectory's clone landed here before a restart and its placeholder still sits
    // at the repository root: refuse a move targeting the repository root itself so we don't
    // collide with that placeholder, while allowing another subdirectory in the landed repo to adopt.
    if (
      landed.state.kind === "landed" &&
      !landed.state.settled &&
      destination.subdirectory === ""
    ) {
      return yield* refused(occupiedMessage(destination.repositoryRoot));
    }
  }
  if (unfinished.some(({ state }) => state.kind === "blocked")) {
    return yield* refused(occupiedMessage(destination.repositoryRoot));
  }
  // Placeholders of clones that never landed stand only for the clone a move would make again.
  const placeholders = new Set(
    unfinished
      .filter(({ state }) => state.kind === "unlanded")
      .map(({ record }) => record.projectId),
  );
  const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const listed = all.filter((project) => !placeholders.has(project.id));
  // A project whose clone has not landed is no project to move into yet.
  const settled = yield* Effect.filter(listed, (project) =>
    tracker.get(project.id).pipe(Effect.map((clone) => clone === null || clone.phase === "done")),
  );
  // Placeholders a restart left anywhere, below the folder new projects go to now or went to
  // before, are no project to move into either.
  const hidden = yield* unfinishedProjectIds(all);
  const project = yield* matchingProject(
    input,
    destination.subdirectory,
    settled.filter((candidate) => !hidden.has(candidate.id)),
  );
  if (project !== undefined) {
    const rootPath = project.repositoryIdentity?.rootPath;
    const subdirectory =
      rootPath === undefined
        ? ""
        : (repositorySubdirectory(
            yield* physicalPath(rootPath),
            yield* physicalPath(project.workspaceRoot),
          ) ?? "");
    return { action: "existing", project, subdirectory, unfinished } satisfies Plan;
  }
  const conflictFolders =
    landed !== undefined && landed.state.kind === "landed" && !landed.state.settled
      ? [destination.workspaceRoot]
      : [...new Set([destination.repositoryRoot, destination.workspaceRoot])];
  for (const folder of conflictFolders) {
    const owner = listed.find((project) => samePath(project.workspaceRoot, folder));
    if (owner !== undefined) {
      return yield* refused(
        `The project "${owner.title}" here already uses ${folder}, with another repository.`,
      );
    }
  }
  const state = yield* folderState(destination.repositoryRoot);
  const action = yield* folderAction(input, destination, state);
  return { action, unfinished } satisfies Plan;
});

const resultOf = (
  destination: Destination,
  plan: Pick<Plan, "action"> & {
    readonly project?: Project;
    readonly subdirectory?: string;
    readonly resume?: UnfinishedClone | undefined;
  },
  status: Result["status"] = "ready",
): Result => {
  const project = plan.action === "existing" ? plan.project : undefined;
  const resume = plan.action === "clone" ? undefined : plan.resume;
  const subdirectory =
    plan.action === "existing"
      ? (plan.subdirectory ?? "")
      : resume === undefined
        ? destination.subdirectory
        : (recordSubdirectory(resume) ?? "");
  return {
    status,
    action: plan.action,
    projectId: project?.id ?? null,
    repository: destination.remoteUrl,
    workspaceRoot: resume?.workspaceRoot ?? project?.workspaceRoot ?? destination.workspaceRoot,
    repositoryRoot:
      resume?.repositoryRoot ?? project?.repositoryIdentity?.rootPath ?? destination.repositoryRoot,
    ...(subdirectory === "" ? {} : { subdirectory }),
  };
};

const cloneResult = (destination: Destination, projectId: ProjectId, status: Result["status"]) => ({
  ...resultOf(destination, { action: "clone" }, status),
  projectId,
});

/** A clone that ended for good: asking again would only clone again. */
const failedResult = (destination: Destination, projectId: ProjectId | null, detail: string) =>
  ({
    ...resultOf(destination, { action: "clone" }, "failed"),
    projectId,
    detail,
  }) satisfies Result;

const drifted = (what: string) => refused(`${what} Review the move again, then accept it.`);

const endedDetail = (clone: { readonly phase: string; readonly error: string | null }) =>
  clone.phase === "cancelled"
    ? "The clone here was cancelled."
    : `The repository could not be cloned here: ${clone.error ?? "git failed."}`;

const CANCELLED = "The move was cancelled.";
/** How many ended moves each side remembers, oldest forgotten first. */
const REMEMBERED = 200;

const claimantOf = (handoffId: string) => `handoff:${handoffId}`;

/**
 * Removes what clones a restart cut short before landing left: placeholder projects still at
 * the folder without threads, staging folders, and the folder while empty, never anything in
 * it. Refuses, changing nothing on disk, when a placeholder stays or the folder filled.
 */
const clearUnfinished = Effect.fn("HandoffProjectProvisioning.clearUnfinished")(function* (
  destination: Destination,
  unfinished: ReadonlyArray<Unfinished>,
) {
  if (unfinished.length === 0) return;
  const projects = yield* ProjectService.ProjectService;
  for (const { record, state } of unfinished) {
    if (state.kind !== "unlanded") continue;
    const deleted = yield* projects
      .delete({
        commandId: CommandId.make(`project-handoff-unfinished:${record.projectId}`),
        projectId: record.projectId,
        onlyAtClone: {
          repositoryRoot: record.repositoryRoot,
          subdirectory: recordSubdirectory(record),
        },
      })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    if (!deleted) {
      return yield* refused(
        `A project here, left by an earlier clone, still uses ${destination.repositoryRoot}.`,
      );
    }
  }
  const root = destination.repositoryRoot;
  const state = yield* folderState(root);
  if (state !== "missing" && state !== "empty") {
    return yield* drifted(`${root} changed here since the move was planned.`);
  }
  for (const { record } of unfinished) yield* reclaimStaging(record);
  // Only the folder left empty, never anything that arrived in it.
  yield* (yield* SourceControlRepositoryService.SourceControlRepositoryService).unprepareClone({
    destinationPath: root,
    destinationExisted: false,
    createdDirectories: [],
  });
  for (const { record } of unfinished) {
    yield* forgetUnfinished(record.projectId).pipe(Effect.ignore);
  }
});

/**
 * The receiving half of a move. One lock orders every change a move makes here (its plan, the
 * records and projects it removes, the clone it registers, a cancel), never the wait for git.
 * It also keeps how recent moves ended, so a move asked again answers the same.
 */
export const make = Effect.gen(function* () {
  const cloneWait = yield* CloneWait;
  const config = yield* ServerConfig.ServerConfig;
  const lock = yield* Semaphore.make(1);
  const serialized = lock.withPermits(1);
  const failures = new Map<string, string>();
  const cancelled = new Set<string>();

  const forgetOldest = (memory: Map<string, string> | Set<string>) => {
    while (memory.size > REMEMBERED) memory.delete(memory.keys().next().value!);
  };
  const endedFor = (claimant: string) =>
    cancelled.has(claimant) ? CANCELLED : failures.get(claimant);
  /** Answers `failed`, and answers the same to whoever asks for this move again. */
  const failFor = (
    claimants: ReadonlyArray<string>,
    destination: Destination,
    projectId: ProjectId | null,
    detail: string,
  ) => {
    for (const claimant of claimants) {
      failures.delete(claimant);
      failures.set(claimant, detail);
    }
    forgetOldest(failures);
    return failedResult(destination, projectId, detail);
  };

  /** Looks, changing nothing: not even the folders a clone would need. */
  const preview = Effect.fn("HandoffProjectProvisioning.preview")(function* (input: Input) {
    const destination = yield* destinationOf(input);
    return resultOf(destination, yield* serialized(planFor(input, destination)));
  });

  /** After the wait: how a clone this move waited on stands, under the lock. */
  const settle = Effect.fn("HandoffProjectProvisioning.settle")(function* (
    destination: Destination,
    projectId: ProjectId,
    claimant: string,
  ) {
    const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
    const projects = yield* ProjectService.ProjectService;
    const ended = endedFor(claimant);
    if (ended !== undefined) return failedResult(destination, projectId, ended);
    const clone = yield* tracker.get(projectId);
    if (clone?.phase === "running") {
      const detail = clone.detail ?? clone.stage;
      return {
        ...cloneResult(destination, projectId, "cloning"),
        ...(detail == null ? {} : { detail }),
      } satisfies Result;
    }
    if (clone !== null && clone.phase !== "done") {
      const detail = endedDetail(clone);
      // One step: interrupted between them, a move would forget its clone ended and clone again.
      return yield* Effect.uninterruptible(
        tracker
          .abandon(projectId)
          .pipe(
            Effect.map((claimants) =>
              failFor([claimant, ...claimants], destination, projectId, detail),
            ),
          ),
      );
    }
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
    if (project === undefined) {
      return failFor([claimant], destination, projectId, "The cloned project was removed here.");
    }
    if (!samePath(project.workspaceRoot, destination.workspaceRoot)) {
      return failFor(
        [claimant],
        destination,
        projectId,
        `The cloned project opened at ${project.workspaceRoot}, not its folder.`,
      );
    }
    return cloneResult(destination, projectId, "ready");
  });

  /**
   * Waits up to `wait` for the clone of `projectId` to end, holding no lock, then settles it.
   * A failed one is cleaned up, as far as it made anything, and answered `failed`.
   */
  const awaitClone = Effect.fn("HandoffProjectProvisioning.awaitClone")(function* (
    destination: Destination,
    projectId: ProjectId,
    claimant: string,
    wait: Duration.Input,
  ) {
    const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
    yield* tracker.stream.pipe(
      Stream.map((clones) => clones.find((clone) => clone.projectId === projectId) ?? null),
      Stream.filter((clone) => clone === null || clone.phase !== "running"),
      Stream.runHead,
      Effect.timeoutOption(wait),
    );
    return yield* serialized(settle(destination, projectId, claimant));
  });

  /**
   * The clone going into the destination, for this move to wait on when it is what the user
   * accepted: a clone, of the folder previewed. The tracker checks that as it claims, so no
   * clone starting meanwhile is claimed unchecked. One that ended is settled for everyone
   * relying on it. Undefined when none applies.
   */
  const joinClone = Effect.fn("HandoffProjectProvisioning.joinClone")(function* (
    input: Pick<Input, "expectedAction" | "expectedWorkspaceRoot">,
    destination: Destination,
    claimant: string,
  ) {
    const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
    const sameFolder =
      input.expectedWorkspaceRoot === undefined ||
      samePath(destination.workspaceRoot, input.expectedWorkspaceRoot);
    const joined = yield* tracker.join({
      destinationPath: destination.repositoryRoot,
      cloneUrl: destination.remoteUrl,
      subdirectory: destination.subdirectory === "" ? null : destination.subdirectory,
      restrictProtocols: true,
      claimant,
      accepts: (clone) =>
        sameFolder && (clone.phase !== "running" || input.expectedAction !== "adopt"),
    });
    if (joined === null) return undefined;
    const { snapshot } = joined;
    if (snapshot.phase === "failed" || snapshot.phase === "cancelled") {
      // Another move's ended clone is cleared only for a clone of the folder this user accepted.
      // A plan for another folder goes on without touching it, and refuses if it drifted.
      if (!joined.claimed) {
        if (!joined.accepted) return undefined;
        if (input.expectedAction === "adopt") {
          return yield* drifted(
            `${destination.repositoryRoot} no longer holds a clone of this repository.`,
          );
        }
      }
      const ended = yield* Effect.uninterruptible(
        tracker
          .abandon(snapshot.projectId)
          .pipe(
            Effect.map((claimants) =>
              failFor(claimants, destination, snapshot.projectId, endedDetail(snapshot)),
            ),
          ),
      );
      return joined.claimed ? { result: ended } : undefined;
    }
    if (!joined.accepted) {
      return yield* drifted(
        sameFolder
          ? `${destination.repositoryRoot} is being cloned here now.`
          : `New projects here now go to ${destination.workspaceRoot}.`,
      );
    }
    if (!joined.compatible) {
      return yield* refused(
        `Another clone into ${destination.repositoryRoot} is in progress here. Try again once it ends.`,
      );
    }
    return { await: snapshot.projectId };
  });

  /** Everything `ensure` decides and changes, under the lock; never waits on git. */
  const step = Effect.fn("HandoffProjectProvisioning.step")(function* (
    input: Input & { readonly handoffId: string },
    destination: Destination,
    claimant: string,
    start: boolean,
  ) {
    const ended = endedFor(claimant);
    if (ended !== undefined) return { result: failedResult(destination, null, ended) };
    const joined = yield* joinClone(input, destination, claimant);
    if (joined !== undefined) return joined;
    const plan = yield* planFor(input, destination);
    const resume = plan.resume;
    const plannedRoot =
      resume?.workspaceRoot ??
      (plan.action === "existing" ? plan.project.workspaceRoot : destination.workspaceRoot);
    // Checked before anything here changes: a plan the user did not accept touches nothing.
    if (
      input.expectedWorkspaceRoot !== undefined &&
      !samePath(plannedRoot, input.expectedWorkspaceRoot)
    ) {
      return yield* drifted(
        plan.action === "existing" || resume !== undefined
          ? `A project here already has this repository, at ${plannedRoot}.`
          : `New projects here now go to ${destination.workspaceRoot}.`,
      );
    }
    // A clone the move accepted may have landed before a restart: that is the checkout adopted.
    if (plan.action !== "existing" && resume === undefined) {
      if (!start) return yield* refused("No clone for this move is running here.");
      if (input.expectedAction !== undefined && input.expectedAction !== plan.action) {
        return yield* drifted(
          plan.action === "adopt"
            ? `${destination.repositoryRoot} now holds a clone of this repository.`
            : `${destination.repositoryRoot} no longer holds a clone of this repository.`,
        );
      }
    }
    const projects = yield* ProjectService.ProjectService;
    // Records whose project is someone's now are only records. Those of clones that never
    // landed stay until a clone goes over their folder, so their projects stay hidden.
    const forgettable = plan.unfinished.filter(({ state }) => state.kind === "stale");
    if (resume !== undefined) {
      // The clone landed before a restart: settle its project where that clone would have.
      const project = yield* projects
        .finishClone({
          projectId: resume.projectId,
          workspaceRoot: resume.repositoryRoot,
          subdirectory: recordSubdirectory(resume) || null,
          strict: true,
        })
        .pipe(Effect.mapError(unavailable));
      for (const { record } of plan.unfinished) {
        if (record === resume || forgettable.some((stale) => stale.record === record)) {
          yield* forgetRecord(record);
        }
      }
      return { result: { ...resultOf(destination, plan), projectId: project.id } };
    }
    if (plan.action === "existing") {
      for (const { record } of forgettable) yield* forgetRecord(record);
      return { result: resultOf(destination, plan) };
    }
    const projectId = ProjectId.make(
      `project-${(yield* (yield* SecureRandom.SecureRandom).uuidV4()).replaceAll("-", "")}`,
    );
    if (plan.action === "adopt") {
      for (const { record } of forgettable) yield* forgetRecord(record);
      const project = yield* projects
        .create({
          commandId: CommandId.make(`project-handoff-adopt:${projectId}`),
          projectId,
          title: input.title,
          workspaceRoot: destination.workspaceRoot,
        })
        .pipe(Effect.mapError(unavailable));
      return { result: { ...resultOf(destination, plan), projectId: project.id } };
    }
    yield* clearUnfinished(destination, plan.unfinished);
    const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const forget = fileSystem.remove(yield* unfinishedFile(projectId), { force: true });
    const record = {
      projectId,
      handoffId: input.handoffId,
      remoteUrl: destination.remoteUrl,
      repositoryRoot: destination.repositoryRoot,
      workspaceRoot: destination.workspaceRoot,
    } satisfies UnfinishedClone;
    // Recorded before the placeholder project exists, and forgotten once it lands or goes.
    yield* recordUnfinished(record);
    const cloneFailure = (detail: string) =>
      new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider: SourceControlProviderKind.make("unknown"),
        detail,
      });
    const hooks = ProjectCloneTracker.projectCloneHooks(projects, {
      strictSubdirectory: true,
      // Fails the clone rather than leave a record that would let a later move remove it.
      afterFinish: () => forget.pipe(Effect.orDie),
    });
    const started = yield* tracker
      .start(
        {
          projectId,
          title: input.title,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          remoteUrl: destination.remoteUrl,
          destinationPath: destination.repositoryRoot,
          ...(destination.subdirectory === "" ? {} : { subdirectory: destination.subdirectory }),
        },
        {
          ...hooks,
          // So a restart that cuts git short can still remove what it wrote.
          onStagingCreated: (stagingPath) =>
            recordUnfinished({ ...record, stagingPath }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.provideService(ServerConfig.ServerConfig, config),
              Effect.mapError(() => cloneFailure("The clone here could not be recorded.")),
            ),
          // A clone without the move's folder never lands, so the destination stays untouched.
          beforeLand: (checkout) =>
            destination.subdirectory === ""
              ? Effect.void
              : ProjectService.checkoutSubdirectory(checkout, destination.subdirectory).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.flatMap((folder) =>
                    folder === null
                      ? Effect.fail(
                          cloneFailure(
                            `The cloned repository has no folder ${destination.subdirectory}.`,
                          ),
                        )
                      : Effect.void,
                  ),
                ),
          deleteProject: (target) =>
            (hooks.deleteProject?.(target) ?? Effect.void).pipe(
              // The record goes either way: a project that stays is no longer the clone's.
              Effect.andThen(forget),
              Effect.ignoreCause({ log: true }),
            ),
        },
        { restrictProtocols: true, claimant },
      )
      .pipe(
        Effect.tapError(() => forget.pipe(Effect.ignore)),
        Effect.result,
      );
    if (started._tag === "Success") return { await: started.success.projectId };
    // A person started a clone there a moment ago: wait on it, as accepted, instead.
    return (
      (yield* joinClone(input, destination, claimant)) ?? {
        result: failFor([claimant], destination, null, started.failure.message),
      }
    );
  });

  /**
   * Has the project ready for a move, as previewed: the matching project, an adopted checkout,
   * or a tracked clone this move claims. Answers `cloning` after `wait`; asking again resumes.
   */
  const ensure = Effect.fn("HandoffProjectProvisioning.ensure")(function* (
    input: Input & { readonly handoffId: string },
    options: { readonly start: boolean; readonly wait?: Duration.Input },
  ) {
    const destination = yield* destinationOf(input);
    const claimant = claimantOf(input.handoffId);
    const next = yield* serialized(step(input, destination, claimant, options.start));
    if ("result" in next) return next.result;
    return yield* awaitClone(destination, next.await, claimant, options.wait ?? cloneWait);
  });

  /**
   * Drops this move's claim on its clone, wherever settings put new projects now; a clone no one
   * else needs stops and is removed. A move asking after this, even one still on its way, is
   * answered `failed` and starts nothing.
   */
  const cancel = Effect.fn("HandoffProjectProvisioning.cancel")(function* (handoffId: string) {
    const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
    const claimant = claimantOf(handoffId);
    const released = yield* serialized(
      Effect.suspend(() => {
        cancelled.delete(claimant);
        cancelled.add(claimant);
        forgetOldest(cancelled);
        return tracker.release(claimant);
      }),
    );
    const clone = released?.snapshot;
    return {
      status: "released",
      action: "clone",
      projectId: clone?.projectId ?? null,
      repository: clone?.remoteUrl ?? "",
      workspaceRoot: clone?.destinationPath ?? "",
      repositoryRoot: clone?.destinationPath ?? "",
    } satisfies Result;
  });

  return { preview, ensure, cancel };
});

export type HandoffProjectProvisioning = Effect.Success<typeof make>;
