import {
  RuntimeCommandError,
  RuntimeUnavailableError,
  type ProjectRuntimeConfig,
  type RuntimePathProblem,
} from "@t3tools/contracts";
import {
  pathMapCovers,
  projectRuntimeExecModes,
  toRuntimePath,
} from "@t3tools/shared/projectRuntimes";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { makeFindDotGit, makeFindGitCommonDir } from "../project/owningProject.ts";
import { ProcessRunner } from "../processRunner.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { gitTempDirectory } from "./git/gitTempDirectory.ts";
import { buildRuntimeExec, isRuntimeFailureExit, runtimeDiagnostics } from "./runtimeExec.ts";

const CHECK_TIMEOUT = Duration.seconds(30);
const MARKER_PREFIX = ".t3-runtime-check-";
const PATH_STATUSES = ["ok", "not-shared", "missing"] as const;

export type RuntimePathLabel = RuntimePathProblem["label"];

export interface RuntimePathCheckResult {
  readonly problems: ReadonlyArray<RuntimePathProblem>;
  /** Every folder looked at, passing or not. */
  readonly checkedCount: number;
  readonly warning?: { readonly expected: string; readonly actual: string };
  /** Default provider homes the runtime cannot see; the provider still runs, with its own history. */
  readonly unsharedHomes?: ReadonlyArray<RuntimePathProblem>;
}

/** How messages name a path on the machine the server runs on. */
export const runtimeHostLabel = (platform: NodeJS.Platform) =>
  platform === "darwin" ? ("Mac" as const) : ("Host" as const);

export const formatWorkdirWarning = (
  displayName: string,
  warning: { readonly expected: string; readonly actual: string },
) =>
  `${displayName} opens in ${warning.actual}, not ${warning.expected}. Sessions T3 Code starts are unaffected; this only matters for agents you start by hand inside the runtime.`;

export const formatUnsharedHomeWarning = (
  displayName: string,
  providerName: string,
  home: RuntimePathProblem,
) =>
  `${home.runtimePath.startsWith("~/") ? home.runtimePath : home.hostPath} isn't shared with ${displayName}, so ${providerName} there can't resume earlier conversations or show their history.`;

const checkScript = [
  "pwd",
  'while [ "$#" -ge 3 ]; do',
  "  dir=$1; marker=$2; token=$3; shift 3",
  '  case $dir in "~/"*) dir=$HOME/${dir#??};; esac',
  "  case $marker in /*) file=$marker;; *) file=$dir/$marker;; esac",
  '  if [ -f "$file" ] && [ "$(cat "$file")" = "$token" ]; then echo ok',
  '  elif [ -d "$dir" ]; then echo not-shared',
  "  else echo missing; fi",
  "done",
].join("\n");

export const runRuntimePathCheck = Effect.fn("runtimePathCheck.run")(function* (input: {
  readonly runtime: ProjectRuntimeConfig;
  readonly runtimeId: string;
  readonly projectRoot: string;
  readonly paths: ReadonlyArray<{ readonly label: RuntimePathLabel; readonly hostPath: string }>;
  /** Checked like `paths`, but one the runtime cannot see is reported, not failed. */
  readonly defaultHomes?: ReadonlyArray<{
    readonly label: RuntimePathLabel;
    readonly hostPath: string;
    /** Where the provider looks inside the runtime; `~/` is the runtime user's home. */
    readonly runtimePath?: string;
  }>;
}) {
  const runner = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const findDotGit = yield* makeFindDotGit;
  const findGitCommonDir = yield* makeFindGitCommonDir;
  const randomHex = random.uuidV4().pipe(Effect.map((uuid) => uuid.replaceAll("-", "")));
  const { runtime, runtimeId, projectRoot } = input;
  const pathMap = runtime.pathMap ?? [];
  const toProblem = (
    label: RuntimePathLabel,
    hostPath: string,
    problem: RuntimePathProblem["problem"],
  ): RuntimePathProblem => ({
    label,
    hostPath,
    runtimePath: toRuntimePath(pathMap, hostPath),
    problem,
  });

  const candidates = [{ label: "project" as const, hostPath: projectRoot }, ...input.paths].filter(
    (entry, index, all) =>
      all.findIndex((o) => o.label === entry.label && o.hostPath === entry.hostPath) === index,
  );

  const markerName = `${MARKER_PREFIX}${yield* randomHex}`;
  const markerFiles: string[] = [];
  const removeMarkers = Effect.forEach(
    markerFiles,
    (file) => fs.remove(file, { force: true }).pipe(Effect.ignore),
    { discard: true },
  );

  return yield* Effect.gen(function* () {
    const hostProblems: RuntimePathProblem[] = [];
    const checked: Array<{
      readonly label: RuntimePathLabel;
      readonly hostPath: string;
      readonly runtimePath: string;
      readonly marker: string;
      readonly token: string;
      readonly defaultHome: boolean;
    }> = [];
    const hostHas = (hostPath: string) =>
      fs.exists(hostPath).pipe(Effect.orElseSucceed(() => false));
    // In a git repository the marker stays out of a concurrent `git add -A` or status. One outside
    // the folder is used only where a path map entry says the runtime sees it, and named by that
    // runtime path; the same-path rule promises only the folder itself.
    const markerIn = Effect.fnUntraced(function* (hostPath: string) {
      const atRoot = { file: path.join(hostPath, markerName), marker: markerName };
      const dotGit = yield* findDotGit(hostPath);
      const commonDir =
        dotGit === undefined ? undefined : yield* findGitCommonDir(dotGit.top, dotGit.type);
      if (commonDir === undefined) return atRoot;
      const directory = gitTempDirectory(path, commonDir);
      const file = path.join(directory, markerName);
      const inside = isWithinRoot(path, directory, hostPath);
      if (!inside && !pathMapCovers(pathMap, directory)) return atRoot;
      yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.ignore);
      return {
        file,
        marker: inside ? path.relative(hostPath, file) : toRuntimePath(pathMap, file),
      };
    });
    const writeMarker = Effect.fnUntraced(function* (label: RuntimePathLabel, hostPath: string) {
      const token = yield* randomHex;
      const { file, marker } = yield* markerIn(hostPath);
      markerFiles.push(file);
      const written = yield* fs.writeFileString(file, token).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (written) return { marker, token };
      yield* Effect.logWarning("Could not write a runtime check file; skipping this folder", {
        label,
      });
      return undefined;
    });
    for (const { label, hostPath } of candidates) {
      if (label === "worktrees") {
        yield* fs.makeDirectory(hostPath, { recursive: true }).pipe(Effect.ignore);
      }
      if (!(yield* hostHas(hostPath))) {
        hostProblems.push(toProblem(label, hostPath, "host-missing"));
        continue;
      }
      const written = yield* writeMarker(label, hostPath);
      if (written === undefined) continue;
      const runtimePath = toRuntimePath(pathMap, hostPath);
      checked.push({ label, hostPath, runtimePath, ...written, defaultHome: false });
    }
    for (const home of input.defaultHomes ?? []) {
      // A default home the host lacks has no history to share.
      if (!(yield* hostHas(home.hostPath))) continue;
      const written = yield* writeMarker(home.label, home.hostPath);
      if (written === undefined) continue;
      const runtimePath = home.runtimePath ?? toRuntimePath(pathMap, home.hostPath);
      checked.push({
        label: home.label,
        hostPath: home.hostPath,
        runtimePath,
        ...written,
        defaultHome: true,
      });
    }
    if (checked.length === 0) {
      return {
        problems: hostProblems,
        checkedCount: candidates.length,
      };
    }

    const commandError = (
      exitCode: number | null,
      timedOut: boolean,
      diagnostics: { readonly diagnostics?: string } = {},
    ) =>
      new RuntimeCommandError({
        runtimeId,
        displayName: runtime.displayName,
        step: "status",
        exitCode,
        timedOut,
        ...diagnostics,
      });
    const exec = yield* Effect.try({
      try: () =>
        buildRuntimeExec({
          runtime,
          projectRoot,
          command: "sh",
          args: [
            "-c",
            checkScript,
            "t3-path-check",
            ...checked.flatMap(({ runtimePath, marker, token }) => [runtimePath, marker, token]),
          ],
          env: {},
          tty: false,
        }),
      catch: (cause) =>
        commandError(null, false, {
          diagnostics: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const result = yield* runner
      .run({
        command: exec.command,
        args: exec.args,
        ...(exec.stdinPreamble === undefined ? {} : { stdin: exec.stdinPreamble }),
        timeout: CHECK_TIMEOUT,
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 65_536,
        outputMode: "truncate",
      })
      .pipe(Effect.mapError((error) => commandError(null, false, { diagnostics: error.message })));
    if (result.timedOut) return yield* commandError(null, true);
    if (isRuntimeFailureExit(runtime, result.code)) {
      return yield* new RuntimeUnavailableError({
        runtimeId,
        displayName: runtime.displayName,
        exitCode: result.code!,
        ...runtimeDiagnostics(result.stderr, result.stdout),
      });
    }

    const [actualDirectory, ...statuses] = result.stdout.trim().split("\n");
    const parsed = statuses.map((line) => PATH_STATUSES.find((status) => status === line.trim()));
    if (
      result.code !== 0 ||
      actualDirectory === undefined ||
      statuses.length !== checked.length ||
      parsed.some((status) => status === undefined)
    ) {
      return yield* commandError(
        result.code,
        false,
        runtimeDiagnostics(result.stderr, result.stdout),
      );
    }

    const unseen = (defaultHome: boolean): RuntimePathProblem[] =>
      checked.flatMap((entry, index) => {
        const status = parsed[index];
        return entry.defaultHome !== defaultHome || status === undefined || status === "ok"
          ? []
          : [
              {
                label: entry.label,
                hostPath: entry.hostPath,
                runtimePath: entry.runtimePath,
                problem: status,
              },
            ];
      });
    const problems = [...hostProblems, ...unseen(false)];
    const unsharedHomes = unseen(true);
    const expected = toRuntimePath(pathMap, projectRoot);
    const actual = actualDirectory.trim();
    const warn = projectRuntimeExecModes(runtime).cwd === "inner" && actual !== expected;
    return {
      problems,
      checkedCount: candidates.length,
      ...(warn ? { warning: { expected, actual } } : {}),
      ...(unsharedHomes.length === 0 ? {} : { unsharedHomes }),
    };
  }).pipe(Effect.ensuring(removeMarkers));
});
