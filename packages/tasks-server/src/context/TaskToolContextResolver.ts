import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isProviderReady, type ServerProvider } from "@t3tools/contracts/server";
import { createModelSelection } from "@t3tools/shared/model";
import type { TaskToolContextInclude, TaskToolContextInput } from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  ProjectStoreV2,
  ProviderRegistry,
  ServerSettingsService,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import type { TaskToolInvocationContext } from "../tools/TaskToolTypes.ts";

export interface TaskProjectCandidate {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
}

export interface TaskProviderCandidate {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string | null;
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly shortName: string | null;
  }>;
}

/**
 * A provider instance the user has configured but cannot use yet. It carries
 * no models: agents read any listed model as one they can offer.
 */
export interface TaskProviderNotSetUp {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string | null;
  readonly reason: string;
}

export interface TaskResolvedProject {
  readonly source: "explicit-project-id" | "workspace-root" | "current-thread" | "only-project";
  readonly project: TaskProjectCandidate;
}

export interface TaskResolvedModel {
  readonly source:
    | "explicit-model-selection"
    | "model-alias"
    | "project-default"
    | "invocation-context"
    | "current-thread"
    | "server-default"
    | "only-model";
  /** Whether the caller deliberately selected this model rather than receiving contextual fallback. */
  readonly explicit: boolean;
  readonly modelSelection: ModelSelection;
}

export interface TaskToolContextResolution {
  readonly invocation: {
    readonly source: TaskToolInvocationContext["source"];
    readonly threadId: string | null;
    readonly turnId: string | null;
    readonly interactionMode: string | null;
    readonly runtimeMode: string | null;
    readonly mutationPolicy: "allow" | "deny";
  };
  readonly projects: ReadonlyArray<TaskProjectCandidate>;
  readonly providers: ReadonlyArray<TaskProviderCandidate>;
  readonly providersNotSetUp: ReadonlyArray<TaskProviderNotSetUp>;
  readonly resolvedProject: TaskResolvedProject | null;
  readonly resolvedModel: TaskResolvedModel | null;
  readonly warnings: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
}

/**
 * The resolution as tools return it. Every project and the providers' model
 * catalogs are large and only needed to pick another project or a model, so
 * they are left out unless included; projects are also listed when the
 * project could not be resolved, so the caller can pick one.
 */
export function compactTaskToolContext(
  resolution: TaskToolContextResolution,
  include: ReadonlyArray<TaskToolContextInclude> = [],
) {
  const { projects, providers, providersNotSetUp, ...rest } = resolution;
  return {
    ...rest,
    ...(include.includes("projects") || rest.resolvedProject === null ? { projects } : {}),
    ...(include.includes("providers") ? { providers, providersNotSetUp } : {}),
  };
}

export interface TaskToolContextResolverShape {
  readonly resolve: (input: {
    readonly args: TaskToolContextInput;
    readonly invocationContext: TaskToolInvocationContext;
  }) => Effect.Effect<TaskToolContextResolution>;
}

export class TaskToolContextResolver extends Context.Service<
  TaskToolContextResolver,
  TaskToolContextResolverShape
>()("@t3tools/tasks-server/context/TaskToolContextResolver") {}

interface ModelCandidate {
  readonly provider: ServerProvider;
  readonly model: ServerProvider["models"][number];
}

function normalize(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function projectCandidate(project: OrchestrationProjectShell): TaskProjectCandidate {
  return {
    id: project.id,
    title: project.title,
    workspaceRoot: project.workspaceRoot,
    defaultModelSelection: project.defaultModelSelection,
  };
}

function providerCandidate(provider: ServerProvider): TaskProviderCandidate {
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName ?? null,
    models: provider.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      shortName: model.shortName ?? null,
    })),
  };
}

function notSetUpReason(provider: ServerProvider): string {
  if (isProviderReady(provider)) return "No models available.";
  if (provider.unavailableReason) return provider.unavailableReason;
  if (provider.message) return provider.message;
  if (!provider.enabled) return "Disabled in settings.";
  if (!provider.installed) return "Not installed.";
  if (provider.auth.status === "unauthenticated") return "Not signed in.";
  return `Status is ${provider.status}.`;
}

function providerNotSetUp(provider: ServerProvider): TaskProviderNotSetUp {
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName ?? null,
    reason: notSetUpReason(provider),
  };
}

function resolveProject(input: {
  readonly args: TaskToolContextInput;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly thread: OrchestrationV2AppThread | undefined;
  readonly warnings: string[];
  readonly errors: string[];
}): TaskResolvedProject | null {
  if (input.args.projectId !== undefined) {
    const project = input.projects.find(({ id }) => id === input.args.projectId);
    if (!project) {
      input.errors.push(`Project '${input.args.projectId}' was not found.`);
      return null;
    }
    return { source: "explicit-project-id", project: projectCandidate(project) };
  }
  if (input.args.workspaceRoot !== undefined) {
    const project = input.projects.find(
      ({ workspaceRoot }) => normalize(workspaceRoot) === normalize(input.args.workspaceRoot),
    );
    if (!project) {
      input.errors.push(
        `No active project was found for workspaceRoot '${input.args.workspaceRoot}'.`,
      );
      return null;
    }
    return { source: "workspace-root", project: projectCandidate(project) };
  }
  if (input.thread) {
    const project = input.projects.find(({ id }) => id === input.thread?.projectId);
    if (project) return { source: "current-thread", project: projectCandidate(project) };
    input.warnings.push(`Current thread '${input.thread.id}' has no active project.`);
  }
  if (input.projects.length === 1) {
    return { source: "only-project", project: projectCandidate(input.projects[0]!) };
  }
  input.errors.push(
    input.projects.length === 0
      ? "No active projects are available for task creation."
      : "Project is ambiguous; provide projectId or workspaceRoot.",
  );
  return null;
}

function aliases(candidate: ModelCandidate): ReadonlyArray<string> {
  const { provider, model } = candidate;
  return [
    provider.instanceId,
    provider.driver,
    provider.displayName ?? "",
    model.slug,
    model.name,
    model.shortName ?? "",
    `${provider.instanceId} ${model.slug}`,
    `${provider.driver} ${model.slug}`,
    `${provider.displayName ?? ""} ${model.name}`,
  ].filter((value) => value.trim().length > 0);
}

function aliasMatches(alias: string, candidates: ReadonlyArray<ModelCandidate>) {
  const query = normalize(alias);
  const exact = candidates.filter((candidate) =>
    aliases(candidate).some((value) => normalize(value) === query),
  );
  if (exact.length > 0) return exact;
  const tokens = query.split(/\s+/).filter(Boolean);
  return candidates.filter((candidate) => {
    const text = normalize(aliases(candidate).join(" "));
    return tokens.length > 0 && tokens.every((token) => text.includes(token));
  });
}

function selection(candidate: ModelCandidate): ModelSelection {
  return createModelSelection(candidate.provider.instanceId, candidate.model.slug);
}

function resolveModel(input: {
  readonly args: TaskToolContextInput;
  readonly context: TaskToolInvocationContext;
  readonly project: TaskResolvedProject | null;
  readonly thread: OrchestrationV2AppThread | undefined;
  readonly serverDefault: ModelSelection | null;
  readonly candidates: ReadonlyArray<ModelCandidate>;
  readonly errors: string[];
}): TaskResolvedModel | null {
  if (input.args.modelSelection) {
    return {
      source: "explicit-model-selection",
      explicit: true,
      modelSelection: input.args.modelSelection,
    };
  }
  if (input.args.modelAlias) {
    const alias = normalize(input.args.modelAlias);
    if (alias === "current") {
      if (input.context.modelSelection) {
        return {
          source: "invocation-context",
          explicit: true,
          modelSelection: input.context.modelSelection,
        };
      }
      if (input.thread) {
        return {
          source: "current-thread",
          explicit: true,
          modelSelection: input.thread.modelSelection,
        };
      }
    }
    if (alias === "project" && input.project?.project.defaultModelSelection) {
      return {
        source: "project-default",
        explicit: true,
        modelSelection: input.project.project.defaultModelSelection,
      };
    }
    const matches = aliasMatches(input.args.modelAlias, input.candidates);
    if (matches.length === 1) {
      return { source: "model-alias", explicit: true, modelSelection: selection(matches[0]!) };
    }
    input.errors.push(
      matches.length > 1
        ? `Model alias '${input.args.modelAlias}' is ambiguous.`
        : `Model alias '${input.args.modelAlias}' did not match an available provider/model.`,
    );
    return null;
  }
  if (input.project?.project.defaultModelSelection) {
    return {
      source: "project-default",
      explicit: false,
      modelSelection: input.project.project.defaultModelSelection,
    };
  }
  if (input.context.modelSelection) {
    return {
      source: "invocation-context",
      explicit: false,
      modelSelection: input.context.modelSelection,
    };
  }
  if (input.thread) {
    return {
      source: "current-thread",
      explicit: false,
      modelSelection: input.thread.modelSelection,
    };
  }
  if (input.serverDefault) {
    return { source: "server-default", explicit: false, modelSelection: input.serverDefault };
  }
  if (input.candidates.length === 1) {
    return {
      source: "only-model",
      explicit: false,
      modelSelection: selection(input.candidates[0]!),
    };
  }
  input.errors.push("Model is ambiguous; provide modelSelection or modelAlias.");
  return null;
}

const make = Effect.gen(function* () {
  const projectStore = yield* ProjectStoreV2;
  const threads = yield* ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry;
  const settingsService = yield* ServerSettingsService;

  const resolve: TaskToolContextResolverShape["resolve"] = Effect.fn(
    "TaskToolContextResolver.resolve",
  )(
    function* ({ args, invocationContext }) {
      const projects = yield* projectStore.listShells();
      const providers = yield* providerRegistry.getProviders;
      const settings = yield* settingsService.getSettings;
      const warnings: string[] = [];
      const errors: string[] = [];
      const thread =
        invocationContext.threadId === undefined
          ? undefined
          : yield* threads.getThreadRecords(invocationContext.threadId, []).pipe(
              Effect.map((records) =>
                records.thread.deletedAt === null ? records.thread : undefined,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      const readyProviders = providers.filter(
        (provider) => isProviderReady(provider) && provider.models.length > 0,
      );
      const candidates = readyProviders.flatMap((provider) =>
        provider.models.map((model) => ({ provider, model })),
      );
      const resolvedProject = resolveProject({ args, projects, thread, warnings, errors });
      const resolvedModel = resolveModel({
        args,
        context: invocationContext,
        project: resolvedProject,
        thread,
        serverDefault: settings.textGenerationModelSelection ?? null,
        candidates,
        errors,
      });
      if (resolvedModel && !resolvedModel.explicit) {
        warnings.push(
          `The resolved model is a contextual fallback (${resolvedModel.source}), not a suitability recommendation. Pass modelSelection or modelAlias explicitly when creating an agent.`,
        );
      }
      return {
        invocation: {
          source: invocationContext.source,
          threadId: invocationContext.threadId ?? null,
          turnId: invocationContext.turnId ?? null,
          interactionMode: invocationContext.interactionMode ?? null,
          runtimeMode: invocationContext.runtimeMode ?? null,
          mutationPolicy: invocationContext.mutationPolicy ?? "deny",
        },
        projects: projects.map(projectCandidate),
        providers: readyProviders.map(providerCandidate),
        providersNotSetUp: providers
          .filter((provider) => !readyProviders.includes(provider))
          .map(providerNotSetUp),
        resolvedProject,
        resolvedModel,
        warnings,
        errors,
      };
    },
    (effect, { invocationContext }) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.succeed({
            invocation: {
              source: invocationContext.source,
              threadId: invocationContext.threadId ?? null,
              turnId: invocationContext.turnId ?? null,
              interactionMode: invocationContext.interactionMode ?? null,
              runtimeMode: invocationContext.runtimeMode ?? null,
              mutationPolicy: invocationContext.mutationPolicy ?? "deny",
            },
            projects: [],
            providers: [],
            providersNotSetUp: [],
            resolvedProject: null,
            resolvedModel: null,
            warnings: [],
            errors: [
              cause instanceof Error && cause.message.trim()
                ? cause.message
                : "Task context could not be loaded.",
            ],
          }),
        ),
      ),
  );
  return { resolve } satisfies TaskToolContextResolverShape;
});

export const TaskToolContextResolverLive = Layer.effect(TaskToolContextResolver, make);
