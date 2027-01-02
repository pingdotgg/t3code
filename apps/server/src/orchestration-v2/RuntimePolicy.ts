import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeCeilingMessage } from "@t3tools/contracts/managedPolicy";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isRuntimeModeAbove, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    readonly includeWorkspace?: boolean;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterRuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "t3/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

const isTruthyEnvValue = (value: unknown): boolean => {
  if (value === undefined) return false;
  if (typeof value !== "string") return true;
  const normalized = value.trim().toLowerCase();
  return Boolean(normalized) && normalized !== "0" && normalized !== "false";
};

const hasEnvValue = (value: unknown): boolean =>
  typeof value === "string" ? value.trim().length > 0 : value !== undefined;

const readHostEnvValue = (
  env: NodeJS.ProcessEnv,
  name: string,
  windows: boolean,
): string | undefined => {
  if (!windows) return env[name];
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target) return value;
  }
  return undefined;
};

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
  | AgentSourceControlEnvironment.AgentSourceControlEnvironment
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const agentEnvironment = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const { managedPolicy } = serverSettings;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    const windows = yield* HostProcess.isWindows;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const snapshot = instance === undefined ? undefined : yield* instance.snapshot.getSnapshot;
        const supportedRuntimeModes = snapshot?.supportedRuntimeModes;
        const cwd =
          input.thread.worktreePath ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));
        const policy = {
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        };
        if (input.includeWorkspace === false)
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make(policy);
        // The turn can still run in its own cwd, as a single-folder thread does.
        const readWorkspace = workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        const hostEnvironment = yield* HostProcess.Environment;
        // Keep an instance's AWS environment together. Mixing a Bedrock region or
        // credentials with checkout credentials can change the model's account.
        const readEnvironment = serverSettings.getSettings.pipe(
          Effect.map((settings) => {
            const instanceSettings = settings.providerInstances[input.modelSelection.instanceId];
            return {
              driver: instance?.driverKind ?? snapshot?.driver ?? instanceSettings?.driver,
              variables: (instanceSettings?.environment ?? []).map(({ name, value }) => ({
                name: windows ? name.toUpperCase() : name,
                value,
              })),
            };
          }),
          Effect.orElseSucceed(() => ({
            driver: instance?.driverKind ?? snapshot?.driver,
            variables: [] as ReadonlyArray<{ readonly name: string; readonly value: unknown }>,
          })),
          Effect.flatMap(({ driver, variables }) =>
            agentEnvironment.forCheckout(cwd).pipe(
              Effect.map((environment) => {
                const instanceEnvValue = (target: string) =>
                  variables.findLast(({ name }) => name === target)?.value;
                const github = variables.some(
                  ({ name }) => name === "GH_TOKEN" || name === "GITHUB_TOKEN",
                );
                const isClaude = driver === "claudeAgent";
                const bedrockUseFlag =
                  instanceEnvValue("CLAUDE_CODE_USE_BEDROCK") ??
                  (isClaude
                    ? readHostEnvValue(hostEnvironment, "CLAUDE_CODE_USE_BEDROCK", windows)
                    : undefined);
                const bedrockBaseUrl =
                  instanceEnvValue("ANTHROPIC_BEDROCK_BASE_URL") ??
                  (isClaude
                    ? readHostEnvValue(hostEnvironment, "ANTHROPIC_BEDROCK_BASE_URL", windows)
                    : undefined);
                const aws =
                  snapshot?.auth?.type === "bedrock" ||
                  variables.some(({ name }) => name.startsWith("AWS_")) ||
                  isTruthyEnvValue(bedrockUseFlag) ||
                  hasEnvValue(bedrockBaseUrl);
                if (!github && !aws) return environment;
                return Object.fromEntries(
                  Object.entries(environment).filter(
                    ([name]) =>
                      !(github && (name === "GH_TOKEN" || name === "GITHUB_TOKEN")) &&
                      !(aws && name.startsWith("AWS_")),
                  ),
                );
              }),
            ),
          ),
        );
        const [workspace, environment] = yield* Effect.all([readWorkspace, readEnvironment], {
          concurrency: 2,
        });
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          ...(Object.keys(environment).length === 0 ? {} : { environment }),
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
