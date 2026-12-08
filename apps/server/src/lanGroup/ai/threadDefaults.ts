import { LanGroupError, type ProjectId } from "@t3tools/contracts";
import { resolveAutomaticModelSelection } from "@t3tools/shared/providerDefaults";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { type ChosenModel, chosenModelProblem, withSupportedOptions } from "./modelChoice.ts";

type LanGroupJobLaunchDefaults = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceStrategy"
>;

/**
 * How a new thread starts in a project, the way the project starts new threads, in a worktree.
 * The model is the one chosen for the job when there is one, else the project's default for new
 * threads (with its usage fallback), else the one the composer would pick by itself.
 */
export class LanGroupAiThreadDefaults extends Context.Service<
  LanGroupAiThreadDefaults,
  {
    readonly forProject: (
      projectId: ProjectId,
      baseBranch: string | null,
      chosen: ChosenModel | null,
    ) => Effect.Effect<LanGroupJobLaunchDefaults, LanGroupError>;
  }
>()("t3/lanGroup/ai/threadDefaults/LanGroupAiThreadDefaults") {}

const failed = (message: string) => (cause: unknown) =>
  new LanGroupError({
    message: `${message}: ${cause instanceof Error ? cause.message : String(cause)}`,
    code: "unavailable",
  });

export const layer = Layer.effect(
  LanGroupAiThreadDefaults,
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const git = yield* GitVcsDriver.GitVcsDriver;

    const forProject = Effect.fn("LanGroupAiThreadDefaults.forProject")(function* (
      projectId: ProjectId,
      baseBranch: string | null,
      chosen: ChosenModel | null,
    ) {
      const project = yield* projects
        .getById(projectId)
        .pipe(Effect.mapError(failed("Could not read the project")));
      if (Option.isNone(project)) {
        return yield* new LanGroupError({
          message: "The project set for group work no longer exists.",
          code: "not-found",
        });
      }
      // The AI pushes its branch for review and for whoever goes next: a plain folder, or one
      // with no remote, would fail later with a message nobody can act on.
      const cwd = project.value.workspaceRoot;
      const remote = yield* git.resolvePrimaryRemoteName(cwd).pipe(Effect.option);
      if (Option.isNone(remote)) {
        return yield* new LanGroupError({
          message: `The project "${project.value.title}" is not a git repository with a remote to push to, so the AI could not start. Pick a project that is a git repository with a remote, in this group's AI settings or in Settings → Personal AI.`,
          code: "invalid",
        });
      }
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(failed("Could not read settings")),
      );
      const defaults = resolveProjectSettings(current, projectId, project.value).settings;
      const available = yield* providers.getProviders;
      let modelSelection = chosen?.selection ?? null;
      if (chosen !== null) {
        const problem = chosenModelProblem(chosen, available, defaults, projectId);
        if (problem !== null)
          return yield* new LanGroupError({ message: problem, code: "invalid" });
      } else {
        modelSelection =
          resolveNewThreadModelSelection({
            defaultSelection: defaults.defaultModelSelection,
            fallbackSelection: defaults.fallbackModelSelection,
            providers: available,
            settings: defaults,
            projectId,
            now: DateTime.toEpochMillis(yield* DateTime.now),
          }).selection ?? resolveAutomaticModelSelection(available, defaults, projectId);
      }
      if (modelSelection === null) {
        return yield* new LanGroupError({
          message: "No AI provider on this machine is ready to start the task.",
          code: "invalid",
        });
      }
      // A branch from another member's machine is on the remote; the default branch starts fresh.
      const baseRef =
        baseBranch ??
        (yield* git
          .resolveDefaultBranchName(cwd, remote.value)
          .pipe(Effect.orElseSucceed(() => null)));
      // A repository with no commit yet, and no branch on the remote, has nothing to base a
      // worktree on: the AI works in the project folder and makes the first commit there.
      const unborn =
        baseRef === null &&
        (yield* git
          .execute({
            operation: "LanGroupAiThreadDefaults.forProject",
            cwd,
            args: ["rev-parse", "--verify", "--quiet", "HEAD"],
            allowNonZeroExit: true,
            timeoutMs: 5_000,
          })
          .pipe(
            Effect.map((result) => result.exitCode === 1),
            Effect.orElseSucceed(() => false),
          ));
      return {
        modelSelection: withSupportedOptions(modelSelection, available),
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: unborn
          ? { type: "root" }
          : baseRef === null
            ? { type: "worktree", baseRef: "HEAD", startFromOrigin: false }
            : { type: "worktree", baseRef, startFromOrigin: true },
      } satisfies LanGroupJobLaunchDefaults;
    });

    return LanGroupAiThreadDefaults.of({ forProject });
  }),
);
