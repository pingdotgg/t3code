import {
  WS_METHODS,
  CommandId,
  ScheduledTaskError,
  ThreadId,
  type AuthSessionId,
  type EnvironmentAuthorizationError,
  type ProjectId,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ProviderInstanceId,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskListResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import {
  scheduledTaskIdForCommand,
  type ScheduledTaskService,
} from "../scheduledTasks/ScheduledTaskService.ts";
import { assertLocalAgentRpcExecutionAllowed } from "./hubOnly.ts";
import type { TeamService } from "./TeamService.ts";
import type { TeamRepository } from "./TeamRepository.ts";
import type { PeerLinks } from "../peer/PeerLinks.ts";
import * as RunnerScheduledTasks from "./RunnerScheduledTasks.ts";

const keepLocalScheduledTasks = (
  repository: TeamRepository["Service"],
  tasks: readonly ScheduledTask[],
) =>
  Effect.filter(tasks, (task) =>
    repository.getRunnerTaskTeam(task.id).pipe(
      Effect.map((teamId) => teamId === null),
      Effect.orElseSucceed(() => false),
    ),
  );

const isTaskError = Schema.is(ScheduledTaskError);
const runnerError = (message: string) => new ScheduledTaskError({ message });
const decodeError = () =>
  runnerError("The attached runner returned an invalid scheduled task response.");

const listAttachedScheduledTasks = Effect.fn("Team.listAttachedScheduledTasks")(
  function* (repository: TeamRepository["Service"], links: PeerLinks["Service"]) {
    const workspace = yield* repository.getWorkspace();
    if (Option.isNone(workspace)) return [];
    const team = workspace.value;
    const [environments, tasks] = yield* Effect.all([
      repository.listEnvironments(team.id),
      repository.listScheduledTaskMetas(team.id),
    ]);
    const lists = yield* Effect.forEach(
      environments.filter((env) => !env.isDefault && env.peerLinkId !== null),
      (env) => {
        const ids = tasks
          .filter((task) => task.environmentId === env.environmentId)
          .map((task) => task.taskId);
        return ids.length === 0
          ? Effect.succeed([])
          : RunnerScheduledTasks.call(links, {
              teamId: team.id,
              environmentId: env.environmentId,
              command: { _tag: "list", ids },
            }).pipe(
              Effect.flatMap(RunnerScheduledTasks.decodeList),
              Effect.flatMap((list) =>
                Effect.forEach(list.tasks, (task) =>
                  repository
                    .isRunnerTaskEnabled(task.id)
                    .pipe(
                      Effect.map((enabled) =>
                        enabled || !task.enabled ? task : { ...task, enabled: false },
                      ),
                    ),
                ),
              ),
              Effect.orElseSucceed(() => []),
            );
      },
      { concurrency: 1 },
    );
    return lists.flat();
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => [])),
);

export const subscribeScheduledTasks = (input: {
  readonly repository: TeamRepository["Service"] | undefined;
  readonly peerLinks: PeerLinks["Service"];
  readonly teamService: TeamService["Service"];
  readonly scheduledTasks: ScheduledTaskService["Service"];
  readonly sessionId: AuthSessionId;
  readonly withVisibleWebhookUrls: (list: ScheduledTaskListResult) => ScheduledTaskListResult;
}) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { repository, peerLinks, teamService, scheduledTasks, sessionId } = input;
      const changes = yield* teamService.openAccessChangeSubscription();
      yield* teamService.assertActorIsActiveMember({ kind: "session", sessionId });
      const filter = Effect.fn("Team.filterScheduledTasks")(function* (
        list: ScheduledTaskListResult,
      ) {
        const local =
          repository === undefined
            ? list.tasks
            : yield* keepLocalScheduledTasks(repository, list.tasks);
        const attached =
          repository === undefined ? [] : yield* listAttachedScheduledTasks(repository, peerLinks);
        const tasks = yield* teamService.filterReadableScheduledTasks(sessionId, [
          ...local,
          ...attached,
        ]);
        return input.withVisibleWebhookUrls({ ...list, tasks });
      });
      const base = scheduledTasks.subscribeList().pipe(Stream.mapEffect(filter));
      const refresh = scheduledTasks.list().pipe(Effect.flatMap(filter));
      const accessRefresh = changes.pipe(
        Stream.filter(
          (change) =>
            change.type === "workspace" ||
            change.type === "view" ||
            change.type === "member" ||
            change.type === "environment" ||
            change.type === "threadView" ||
            change.type === "scheduledTaskMeta",
        ),
        Stream.mapEffect(() => refresh),
      );
      const isTeam = yield* teamService.isTeamConfigured();
      const runnerRefresh =
        repository === undefined || !isTeam
          ? Stream.never
          : Stream.tick("15 seconds").pipe(
              Stream.drop(1),
              Stream.mapEffect(() => refresh),
            );
      return Stream.merge(base, Stream.merge(accessRefresh, runnerRefresh), {
        haltStrategy: "left",
      });
    }),
  );

export function makeScheduledTaskMutationHandlers({
  teamService,
  scheduledTasks,
  currentSessionId,
  assertTeamProviderAllowedForProject,
  repository,
  peerLinks,
  localEnvironmentId,
}: {
  readonly teamService: TeamService["Service"];
  readonly scheduledTasks: ScheduledTaskService["Service"];
  readonly currentSessionId: AuthSessionId;
  readonly repository: TeamRepository["Service"] | undefined;
  readonly peerLinks: PeerLinks["Service"];
  readonly localEnvironmentId: Effect.Effect<EnvironmentId>;
  readonly assertTeamProviderAllowedForProject: (
    projectId: ProjectId,
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, EnvironmentAuthorizationError>;
}) {
  const loadRunnerTarget = Effect.fn("Team.loadRunnerScheduledTaskTarget")(function* (
    id: ScheduledTaskId,
  ) {
    if (repository === undefined) return null;
    const managedTeam = yield* repository.getRunnerTaskTeam(id).pipe(Effect.mapError(decodeError));
    if (managedTeam !== null) return yield* runnerError("Manage this task on its team hub.");
    const meta = yield* teamService.getScheduledTaskMeta(id);
    if (Option.isNone(meta)) return null;
    const environmentId = yield* localEnvironmentId;
    return meta.value.environmentId === environmentId
      ? null
      : {
          environmentId: meta.value.environmentId,
          teamId: meta.value.teamId,
        };
  });
  const readAttachedTask = (
    target: {
      environmentId: EnvironmentId;
      teamId: Parameters<typeof RunnerScheduledTasks.call>[1]["teamId"];
    },
    id: ScheduledTaskId,
  ) =>
    RunnerScheduledTasks.call(peerLinks, { ...target, command: { _tag: "list", ids: [id] } }).pipe(
      Effect.flatMap(RunnerScheduledTasks.decodeList),
      Effect.mapError((error) => (isTaskError(error) ? error : decodeError())),
      Effect.map((list) => list.tasks.find((task) => task.id === id) ?? null),
    );
  const writeRunnerEnabled = (id: ScheduledTaskId, enabled: boolean) =>
    repository === undefined
      ? Effect.fail(decodeError())
      : repository.setRunnerTaskEnabled(id, enabled).pipe(Effect.mapError(decodeError));
  const runnerTaskEnabled = (id: ScheduledTaskId) =>
    repository === undefined
      ? Effect.fail(decodeError())
      : repository.isRunnerTaskEnabled(id).pipe(Effect.mapError(decodeError));
  const refreshRunnerTask = (id: ScheduledTaskId) =>
    teamService
      .getScheduledTaskMeta(id)
      .pipe(
        Effect.flatMap(
          Option.match({ onNone: () => Effect.void, onSome: teamService.publishScheduledTaskMeta }),
        ),
      );
  return {
    [WS_METHODS.scheduledTasksUpsert]: Effect.fn("Ws.scheduledTasksUpsert")(function* (
      input: ScheduledTaskUpsertInput,
    ) {
      const targetId =
        input.id ??
        (input.commandId !== undefined ? scheduledTaskIdForCommand(input.commandId) : undefined);
      const target = targetId === undefined ? null : yield* loadRunnerTarget(targetId);
      const requestedEnvironmentId = input.teamMeta?.environmentId ?? target?.environmentId;
      if (target !== null && requestedEnvironmentId !== target.environmentId) {
        return yield* runnerError("A scheduled task cannot move between team environments.");
      }
      if (
        repository !== undefined &&
        requestedEnvironmentId !== undefined &&
        requestedEnvironmentId !== (yield* localEnvironmentId)
      ) {
        return yield* teamService.withScheduledTaskWorkspaceGate(
          Effect.gen(function* () {
            const workspace = yield* repository.getWorkspace().pipe(Effect.mapError(decodeError));
            if (Option.isNone(workspace))
              return yield* runnerError("The team workspace is unavailable.");
            const remote = { teamId: workspace.value.id, environmentId: requestedEnvironmentId };
            const hash = yield* repository
              .getRunnerSecretHash(remote)
              .pipe(Effect.mapError(decodeError));
            if (hash === null)
              return yield* runnerError("The attached runner has no scheduled task binding.");
            const id =
              targetId ??
              scheduledTaskIdForCommand(
                CommandId.make(
                  yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
                    Effect.mapError(decodeError),
                  ),
                ),
              );
            if (
              target === null &&
              targetId !== undefined &&
              (yield* scheduledTasks.list()).tasks.some((task) => task.id === targetId)
            ) {
              return yield* runnerError("A scheduled task cannot move between team environments.");
            }
            const existingTask = target === null ? null : yield* readAttachedTask(remote, id);
            if (existingTask === null && input.requireExisting === true) {
              return yield* runnerError(
                "The scheduled task does not exist on the attached runner.",
              );
            }
            const plan = yield* teamService.authorizeScheduledTaskUpsert({
              sessionId: currentSessionId,
              input: {
                ...input,
                teamMeta: { ...input.teamMeta, environmentId: requestedEnvironmentId },
              },
              existingTask,
              attachedRunner: true,
            });
            if (Option.isNone(plan))
              return yield* runnerError("The team workspace is unavailable.");
            const provider = yield* teamService.loadRunnerProvider(
              plan.value.teamId,
              input.modelSelection.instanceId,
            );
            const authority = { ...plan.value, taskId: id };
            const persist = (enabled: boolean) =>
              teamService
                .persistScheduledTaskMeta(authority, {
                  projectId: input.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  enabled,
                })
                .pipe(Effect.mapError(decodeError));
            const wasEnabled = target !== null && (yield* runnerTaskEnabled(id));
            if (target === null) yield* persist(false);
            else yield* writeRunnerEnabled(id, false);
            const saved = yield* RunnerScheduledTasks.call(peerLinks, {
              ...remote,
              command: { _tag: "upsert", input, id, provider },
            }).pipe(
              Effect.flatMap(RunnerScheduledTasks.decodeMutation),
              Effect.mapError((error) => (isTaskError(error) ? error : decodeError())),
              Effect.tapError(() =>
                Effect.gen(function* () {
                  if (wasEnabled && existingTask !== null) {
                    const current = yield* readAttachedTask(remote, id).pipe(
                      Effect.orElseSucceed(() => null),
                    );
                    if (current?.updatedAt === existingTask.updatedAt && current.enabled) {
                      yield* writeRunnerEnabled(id, true).pipe(Effect.ignore);
                    }
                  }
                  yield* refreshRunnerTask(id);
                }),
              ),
            );
            const meta = yield* persist(saved.task.enabled);
            yield* teamService.publishScheduledTaskMeta(meta);
            return saved;
          }),
        );
      }
      const existingTask =
        targetId !== undefined
          ? ((yield* scheduledTasks.list()).tasks.find((candidate) => candidate.id === targetId) ??
            null)
          : null;
      const teamMetaPlan = yield* teamService.authorizeScheduledTaskUpsert({
        sessionId: currentSessionId,
        input,
        existingTask,
      });
      yield* assertTeamProviderAllowedForProject(input.projectId, input.modelSelection.instanceId);
      const saved = yield* scheduledTasks.upsert(
        input,
        Option.isSome(teamMetaPlan) ? { teamMeta: teamMetaPlan.value } : undefined,
      );
      return saved;
    }),
    [WS_METHODS.scheduledTasksSetEnabled]: (input: ScheduledTaskSetEnabledInput) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(
          teamService.withScheduledTaskWorkspaceGate(
            Effect.gen(function* () {
              const target = yield* loadRunnerTarget(input.id);
              if (target !== null) {
                const isPausing = !input.enabled && (yield* runnerTaskEnabled(input.id));
                const current = input.enabled ? yield* readAttachedTask(target, input.id) : null;
                yield* teamService.assertCanMutateScheduledTask(currentSessionId, input.id, null, {
                  action: isPausing ? "pause" : "manage",
                });
                if (input.enabled && current?.threadId != null) {
                  yield* teamService.assertCanMutateScheduledTask(
                    currentSessionId,
                    input.id,
                    current.threadId,
                  );
                }
                if (!input.enabled) yield* writeRunnerEnabled(input.id, false);
                const result = yield* RunnerScheduledTasks.call(peerLinks, {
                  ...target,
                  command: { _tag: "setEnabled", input },
                }).pipe(
                  Effect.flatMap(RunnerScheduledTasks.decodeMutation),
                  Effect.mapError((error) => (isTaskError(error) ? error : decodeError())),
                  Effect.tapError(() => refreshRunnerTask(input.id)),
                );
                if (input.enabled) yield* writeRunnerEnabled(input.id, true);
                yield* refreshRunnerTask(input.id);
                const [task] = yield* teamService.filterReadableScheduledTasks(currentSessionId, [
                  result.task,
                ]);
                const { webhook: _redacted, ...redactedTask } = result.task;
                return { task: task ?? redactedTask };
              }
              const existing = (yield* scheduledTasks.list()).tasks.find(
                (candidate) => candidate.id === input.id,
              );
              yield* teamService.assertCanMutateScheduledTask(
                currentSessionId,
                input.id,
                existing?.threadId ? ThreadId.make(existing.threadId) : null,
                { action: !input.enabled && existing?.enabled ? "pause" : "manage" },
              );
              const result = yield* scheduledTasks.setEnabled(input);
              if (!result.task.webhook) return result;
              const canReadWebhook = yield* teamService
                .assertCanReadScheduledTaskWebhooks(
                  currentSessionId,
                  input.id,
                  result.task.threadId,
                )
                .pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
              if (canReadWebhook) return result;
              const { webhook: _redacted, ...task } = result.task;
              return { task };
            }),
          ),
        ),
      ),
    [WS_METHODS.scheduledTasksDelete]: (input: ScheduledTaskDeleteInput) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(
          teamService.withScheduledTaskWorkspaceGate(
            Effect.gen(function* () {
              const target = yield* loadRunnerTarget(input.id);
              if (target !== null) {
                yield* teamService.assertCanMutateScheduledTask(currentSessionId, input.id, null, {
                  action: "delete",
                });
                yield* writeRunnerEnabled(input.id, false);
                const result = yield* RunnerScheduledTasks.call(peerLinks, {
                  ...target,
                  command: { _tag: "delete", input },
                }).pipe(
                  Effect.flatMap(RunnerScheduledTasks.decodeDelete),
                  Effect.mapError((error) => (isTaskError(error) ? error : decodeError())),
                );
                yield* teamService.deleteScheduledTaskMeta(input.id);
                return result;
              }
              const existing = (yield* scheduledTasks.list()).tasks.find(
                (candidate) => candidate.id === input.id,
              );
              yield* teamService.assertCanMutateScheduledTask(
                currentSessionId,
                input.id,
                existing?.threadId ? ThreadId.make(existing.threadId) : null,
                { action: "delete" },
              );
              return yield* scheduledTasks.delete(input);
            }),
          ),
        ),
      ),
    [WS_METHODS.scheduledTasksRunNow]: Effect.fn("Ws.scheduledTasksRunNow")(function* (
      input: ScheduledTaskRunNowInput,
    ) {
      const target = yield* loadRunnerTarget(input.id);
      if (target !== null) {
        yield* teamService.assertCanMutateScheduledTask(currentSessionId, input.id, null, {
          isRunNow: true,
        });
        if (!(yield* runnerTaskEnabled(input.id))) {
          return yield* runnerError("Enable the attached scheduled task before running it.");
        }
        const current = yield* readAttachedTask(target, input.id);
        if (!current) return yield* runnerError("The scheduled task no longer exists.");
        if (current.threadId !== null) {
          yield* teamService.assertCanMutateScheduledTask(
            currentSessionId,
            input.id,
            current.threadId,
            { isRunNow: true },
          );
        }
        return yield* RunnerScheduledTasks.call(peerLinks, {
          ...target,
          command: { _tag: "runNow", id: input.id },
        }).pipe(
          Effect.flatMap(RunnerScheduledTasks.decodeMutation),
          Effect.mapError((error) => (isTaskError(error) ? error : decodeError())),
        );
      }
      return yield* Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(assertLocalAgentRpcExecutionAllowed),
        Effect.andThen(
          teamService.withScheduledTaskWorkspaceGate(
            Effect.gen(function* () {
              const existing = (yield* scheduledTasks.list()).tasks.find(
                (candidate) => candidate.id === input.id,
              );
              yield* teamService.assertCanMutateScheduledTask(
                currentSessionId,
                input.id,
                existing?.threadId ? ThreadId.make(existing.threadId) : null,
                { isRunNow: true },
              );
              return yield* scheduledTasks.runNow(input);
            }),
          ),
        ),
      );
    }),
    [WS_METHODS.scheduledTasksRotateWebhookToken]: (input: ScheduledTaskRotateWebhookTokenInput) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(
          teamService.withScheduledTaskWorkspaceGate(
            Effect.gen(function* () {
              const target = yield* loadRunnerTarget(input.id);
              if (target !== null) {
                const current = yield* readAttachedTask(target, input.id);
                if (!current) return yield* runnerError("The scheduled task no longer exists.");
                yield* teamService.assertCanMutateScheduledTask(
                  currentSessionId,
                  input.id,
                  current.threadId,
                );
                return yield* RunnerScheduledTasks.call(peerLinks, {
                  ...target,
                  command: { _tag: "rotateWebhook", input },
                }).pipe(
                  Effect.flatMap(RunnerScheduledTasks.decodeMutation),
                  Effect.mapError((error) => (isTaskError(error) ? error : decodeError())),
                );
              }
              const existing = (yield* scheduledTasks.list()).tasks.find(
                (candidate) => candidate.id === input.id,
              );
              yield* teamService.assertCanMutateScheduledTask(
                currentSessionId,
                input.id,
                existing?.threadId ? ThreadId.make(existing.threadId) : null,
              );
              return yield* scheduledTasks.rotateWebhookToken(input);
            }),
          ),
        ),
      ),
    [WS_METHODS.scheduledTasksListWebhookDeliveries]: Effect.fn(
      "Ws.scheduledTasksListWebhookDeliveries",
    )(function* (input: ScheduledTaskListWebhookDeliveriesInput) {
      const target = yield* loadRunnerTarget(input.id);
      const current =
        target === null
          ? (yield* scheduledTasks.list()).tasks.find((task) => task.id === input.id)
          : yield* readAttachedTask(target, input.id);
      yield* teamService.assertCanReadScheduledTaskWebhooks(
        currentSessionId,
        input.id,
        current?.threadId ?? null,
      );
      return target === null
        ? yield* scheduledTasks.listWebhookDeliveries(input)
        : yield* RunnerScheduledTasks.call(peerLinks, {
            ...target,
            command: { _tag: "listDeliveries", input },
          }).pipe(
            Effect.flatMap(RunnerScheduledTasks.decodeDeliveries),
            Effect.mapError((error) => (isTaskError(error) ? error : decodeError())),
          );
    }),
    [WS_METHODS.scheduledTasksGetWebhookDelivery]: Effect.fn("Ws.scheduledTasksGetWebhookDelivery")(
      function* (input: ScheduledTaskGetWebhookDeliveryInput) {
        const target = yield* loadRunnerTarget(input.id);
        const current =
          target === null
            ? (yield* scheduledTasks.list()).tasks.find((task) => task.id === input.id)
            : yield* readAttachedTask(target, input.id);
        yield* teamService.assertCanReadScheduledTaskWebhooks(
          currentSessionId,
          input.id,
          current?.threadId ?? null,
        );
        return target === null
          ? yield* scheduledTasks.getWebhookDelivery(input)
          : yield* RunnerScheduledTasks.call(peerLinks, {
              ...target,
              command: { _tag: "getDelivery", input },
            }).pipe(
              Effect.flatMap(RunnerScheduledTasks.decodeDelivery),
              Effect.mapError((error) => (isTaskError(error) ? error : decodeError())),
            );
      },
    ),
  };
}
