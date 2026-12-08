import type { ProjectId, ProjectRuntimeConfig, ProjectRuntimeId } from "@t3tools/contracts";
import { RUN_IN_AUTO, RUN_IN_HOST } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandProjectRuntimeArgs, projectRuntimeById } from "@t3tools/shared/projectRuntimes";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { fileBasename } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { T3ProjectFileLoader } from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export type ProjectRuntimeResolution =
  | { readonly kind: "host"; readonly source: "auto" | "chosen" }
  | {
      readonly kind: "runtime";
      readonly source: "auto" | "chosen";
      readonly runtimeId: ProjectRuntimeId;
      readonly runtime: ProjectRuntimeConfig;
      /** The expanded path that made Auto pick this runtime. */
      readonly detectPath?: string;
    }
  // A chosen id that is not configured must not fall back to the host: the user picked a runtime.
  | { readonly kind: "missing"; readonly runtimeId: string };

export class ProjectRuntimeResolver extends Context.Service<
  ProjectRuntimeResolver,
  {
    /** `workspaceRoot` is the project's root, not a thread worktree. Never fails. */
    readonly resolve: (input: {
      readonly projectId: ProjectId | null;
      readonly workspaceRoot: string;
    }) => Effect.Effect<ProjectRuntimeResolution>;
    /** The first runtime, in settings order, with a detect path that exists. Never fails. */
    readonly detect: (input: { readonly workspaceRoot: string }) => Effect.Effect<{
      readonly runtimeId: ProjectRuntimeId;
      readonly runtime: ProjectRuntimeConfig;
      readonly detectPath: string;
    } | null>;
  }
>()("t3/projectRuntimes/ProjectRuntimeResolver") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsService;
  const projectFileLoader = yield* T3ProjectFileLoader;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  /** The absolute path when it exists, else null. */
  const existingDetectPath = Effect.fn("ProjectRuntimeResolver.existingDetectPath")(function* (
    detectPath: string,
    workspaceRoot: string,
  ) {
    const expanded = expandProjectRuntimeArgs([detectPath], {
      name: fileBasename(workspaceRoot),
      projectRoot: workspaceRoot,
    });
    if (expanded._tag === "Missing") return null;
    const home = expandHomePath(expanded.args[0]!, yield* HostProcess.HomeDirectory);
    const absolute = path.isAbsolute(home) ? home : path.join(workspaceRoot, home);
    return (yield* fs.exists(absolute).pipe(Effect.orElseSucceed(() => false))) ? absolute : null;
  });

  const detect: ProjectRuntimeResolver["Service"]["detect"] = Effect.fn(
    "ProjectRuntimeResolver.detect",
  )(function* ({ workspaceRoot }) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    for (const [runtimeId, runtime] of Object.entries(settings.runtimes ?? {})) {
      for (const detectPath of runtime.detect?.paths ?? []) {
        const matched = yield* existingDetectPath(detectPath, workspaceRoot);
        if (matched !== null) {
          return { runtimeId: runtimeId as ProjectRuntimeId, runtime, detectPath: matched };
        }
      }
    }
    return null;
  });

  const resolve: ProjectRuntimeResolver["Service"]["resolve"] = Effect.fn(
    "ProjectRuntimeResolver.resolve",
  )(function* ({ projectId, workspaceRoot }) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const projectFile = Option.getOrNull(yield* projectFileLoader.load(workspaceRoot));
    const { value: runIn } = resolveProjectFileBackedSetting(
      "runIn",
      resolveProjectSettings(settings, projectId).settings.runIn,
      projectFile,
    );
    const runtimes = settings.runtimes ?? {};

    if (runIn === RUN_IN_HOST) return { kind: "host", source: "chosen" } as const;
    if (runIn !== RUN_IN_AUTO) {
      const runtime = projectRuntimeById(runtimes, runIn);
      return runtime === undefined
        ? ({ kind: "missing", runtimeId: runIn } as const)
        : ({
            kind: "runtime",
            source: "chosen",
            runtimeId: runIn as ProjectRuntimeId,
            runtime,
          } as const);
    }

    const detected = yield* detect({ workspaceRoot });
    return detected === null
      ? ({ kind: "host", source: "auto" } as const)
      : ({ kind: "runtime", source: "auto", ...detected } as const);
  });

  return ProjectRuntimeResolver.of({ resolve, detect });
});

export const layer = Layer.effect(ProjectRuntimeResolver, make);
