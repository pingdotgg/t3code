import * as NodeOS from "node:os";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type {
  NativeInstructionSources,
  UserInstructionFile,
} from "@t3tools/provider-core/server/userInstructions";
import { CommandId, type ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

/** A listed file the session could not read; shown to the user in the thread. */
export interface UserInstructionProblem {
  readonly path: string;
  readonly reason: string;
}

export interface LoadedUserInstructions {
  readonly files: ReadonlyArray<UserInstructionFile>;
  /** Listed files left out because the provider already reads them. */
  readonly loadedNatively: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<UserInstructionProblem>;
}

// Claude Code stops following imports five levels deep.
const MAX_IMPORT_DEPTH = 5;
const FENCE = /^\s*(```|~~~)/;
const IMPORT = /(?:^|\s)@([^\s`]+)/g;

/** `@path` imports in a Claude Code memory file, outside code blocks and code spans. */
export function claudeMemoryImports(text: string): Array<string> {
  const imports: Array<string> = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const match of line.replaceAll(/`[^`]*`/g, " ").matchAll(IMPORT)) {
      imports.push(match[1]!);
    }
  }
  return imports;
}

const describeError = (error: PlatformError.PlatformError) => {
  const reason = error.reason;
  if (reason._tag === "NotFound") return "not found";
  if (reason._tag === "PermissionDenied") return "permission denied";
  return reason.message;
};

const projectDirectories = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  search: NonNullable<NativeInstructionSources["projectSearch"]>,
) {
  const directories: Array<string> = [];
  let directory = path.resolve(cwd);
  const stopAtGitRoot = search === "git-root";
  while (true) {
    directories.push(directory);
    if (search === "cwd") return directories;
    if (stopAtGitRoot) {
      const isGitRoot = yield* fileSystem
        .exists(path.join(directory, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (isGitRoot) return directories;
    }
    const parent = path.dirname(directory);
    // Without a Git root, Codex reads only the working directory.
    if (parent === directory) return stopAtGitRoot ? directories.slice(0, 1) : directories;
    directory = parent;
  }
});

const frontMatter = (text: string) => /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";

/** Real paths of every instruction file the provider reads by itself in this session. */
const nativeInstructionFiles = Effect.fn("UserInstructionFiles.nativeInstructionFiles")(function* (
  native: NativeInstructionSources,
  home: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const choices: Array<ReadonlyArray<string>> = native.globalFiles.map((choice) =>
    (typeof choice === "string" ? [choice] : choice).map((file) => expandHomePath(file, home)),
  );
  if (native.cwd !== null && native.projectFileNames.length > 0) {
    for (const directory of yield* projectDirectories(
      fileSystem,
      path,
      native.cwd,
      native.projectSearch ?? "filesystem-root",
    )) {
      for (const choice of native.projectFileNames) {
        choices.push(
          (typeof choice === "string" ? [choice] : choice).map((name) =>
            path.join(directory, name),
          ),
        );
      }
    }
  }
  const candidates: Array<string> = [];
  for (const choice of choices) {
    for (const file of choice) {
      if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) {
        candidates.push(file);
        break;
      }
    }
  }
  if (native.ruleDirectories !== undefined) {
    const rules = native.ruleDirectories;
    const directories = [
      ...rules.global.map((directory) => expandHomePath(directory, home)),
      ...(native.cwd === null
        ? []
        : rules.project.map((directory) => path.resolve(native.cwd!, directory))),
    ];
    for (const directory of directories) {
      const entries = yield* fileSystem
        .readDirectory(directory, { recursive: true })
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const entry of entries) {
        if (!entry.endsWith(".md")) continue;
        const file = path.join(directory, entry);
        const text = yield* fileSystem
          .readFileString(file)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (text === undefined || rules.conditional.test(frontMatter(text))) continue;
        candidates.push(file);
      }
    }
  }
  const loaded = new Set<string>();
  const visit = Effect.fnUntraced(function* (
    file: string,
    depth: number,
  ): Effect.fn.Return<void, never, never> {
    const real = yield* fileSystem.realPath(file).pipe(Effect.orElseSucceed(() => undefined));
    if (real === undefined || loaded.has(real)) return;
    loaded.add(real);
    if (native.followsImports !== true || depth >= MAX_IMPORT_DEPTH) return;
    const text = yield* fileSystem.readFileString(real).pipe(Effect.orElseSucceed(() => undefined));
    if (text === undefined) return;
    for (const imported of claudeMemoryImports(text)) {
      // Relative imports resolve from the file's own folder, a symlink's included.
      yield* visit(path.resolve(path.dirname(file), expandHomePath(imported, home)), depth + 1);
    }
  });
  for (const candidate of candidates) yield* visit(candidate, 0);
  return loaded;
});

/**
 * Reads the files in `agentInstructionFiles` for one provider session, leaving out the ones the
 * provider reads by itself. A file is read fresh every time, so an edit reaches the next session.
 */
export const loadUserInstructionFiles = Effect.fn("UserInstructionFiles.load")(function* (
  paths: ReadonlyArray<string>,
  native: NativeInstructionSources,
  home: string = NodeOS.homedir(),
) {
  if (paths.length === 0) {
    return { files: [], loadedNatively: [], problems: [] } satisfies LoadedUserInstructions;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const nativeFiles = yield* nativeInstructionFiles(native, home);
  const blocked = native.deliveryBlocked;
  const files: Array<UserInstructionFile> = [];
  const loadedNatively: Array<string> = [];
  const problems: Array<UserInstructionProblem> = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const expanded = expandHomePath(path, home);
    if (!pathApi.isAbsolute(expanded)) {
      problems.push({ path, reason: "not an absolute path" });
      continue;
    }
    const real = yield* fileSystem.realPath(expanded).pipe(
      Effect.map((value) => ({ value })),
      Effect.catch((error) => Effect.succeed({ error: describeError(error) })),
    );
    if ("error" in real) {
      problems.push({ path, reason: real.error });
      continue;
    }
    if (seen.has(real.value)) continue;
    seen.add(real.value);
    if (nativeFiles.has(real.value)) {
      loadedNatively.push(path);
      continue;
    }
    const text = yield* fileSystem.readFileString(real.value).pipe(
      Effect.map((value) => ({ value })),
      Effect.catch((error) => Effect.succeed({ error: describeError(error) })),
    );
    if ("error" in text) {
      problems.push({ path, reason: text.error });
      continue;
    }
    if (text.value.trim() === "") continue;
    if (blocked !== undefined) problems.push({ path, reason: blocked });
    else files.push({ path, text: text.value });
  }
  return { files, loadedNatively, problems } satisfies LoadedUserInstructions;
});

/** Shows the thread's running turn which listed instruction files its agent did not get. */
export const announceUserInstructionProblems = Effect.fn("UserInstructionFiles.announceProblems")(
  function* (
    services: {
      readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
      readonly eventSink: EventSink.EventSinkV2["Service"];
      readonly ids: IdAllocator.IdAllocatorV2["Service"];
    },
    threadId: ThreadId,
    problems: ReadonlyArray<UserInstructionProblem>,
  ) {
    const records = yield* services.projections.getThreadRecords(threadId, ["runs"]);
    // Most providers read the files while their session opens, before the run reports running.
    const run = records.runs.findLast(
      (candidate) =>
        candidate.status === "preparing" ||
        candidate.status === "queued" ||
        candidate.status === "starting" ||
        candidate.status === "running" ||
        candidate.status === "waiting",
    );
    if (run === undefined) {
      return yield* Effect.logWarning("user-instruction-files.unread-without-run", {
        threadId,
        problems,
      });
    }
    const now = yield* DateTime.now;
    const signal = "user-instruction-files";
    const commandId = CommandId.make(`command:${signal}:${run.id}`);
    yield* services.eventSink.write({
      events: [
        {
          id: yield* services.ids.allocate.event({ threadId, commandId }),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id: services.ids.derive.runSignalTurnItem({ runId: run.id, signal }),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position.
            ordinal: 0,
            status: "completed",
            title:
              problems.length === 1
                ? "An instruction file was not added"
                : `${problems.length} instruction files were not added`,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            level: "warning",
            message: problems.map((problem) => `${problem.path}: ${problem.reason}`).join("\n"),
          },
        },
      ],
    });
  },
  (effect, _services, threadId: ThreadId) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("user-instruction-files.notice-failed", { threadId, cause }),
      ),
    ),
);
