import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadShell,
  type PullRequestListEntry,
  type ServerSettings,
  type ThreadId,
  type ThreadPullRequestLink,
  TrimmedNonEmptyString,
  effectiveBotName,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import { routineSpan } from "@t3tools/shared/routineSpan";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isTerminalRunStatus } from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as BotIssueTriageService from "./BotIssueTriageService.ts";
import * as BotService from "./BotService.ts";
import * as BotSupervisionLaneService from "./BotSupervisionLaneService.ts";
import * as BotWatchdogService from "./BotWatchdogService.ts";
import { BOT_FOLDER, buildBotAgentsMd } from "./botCharter.ts";

const PR_SWEEP_INTERVAL: Duration.Input = "10 minutes";
const STALE_RUN_SWEEP_INTERVAL: Duration.Input = "5 minutes";
const ISSUE_TRIAGE_SWEEP_INTERVAL: Duration.Input = "5 minutes";
const STALE_RUN_THRESHOLD_MS = 20 * 60_000;
const PR_DISCOVERY_LIMIT = 20;
/** Every run status for which `!isTerminalRunStatus(status)` holds, so the status index answers the read. */
const NON_TERMINAL_RUN_STATUSES = [
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2RunStatus>;

type MonitorNotificationSource = Extract<
  OrchestrationV2NotificationSource,
  { readonly kind: "monitor" }
>;

interface SettingsSnapshot {
  readonly botEnabled: boolean;
  readonly botThreadId: ThreadId | null;
  readonly botName: string;
  readonly botModelSelection: ModelSelection | null;
  readonly botLaneModelSelection: ModelSelection | null;
}

interface ActionableOrphanPullRequest {
  readonly project: OrchestrationProjectShell;
  readonly pr: PullRequestListEntry;
  readonly issues: ReadonlyArray<string>;
}

interface StaleThreadCandidate {
  readonly thread: OrchestrationV2ThreadShell;
  readonly staleKey: string;
  readonly elapsedMinutes: number;
}

export class BotSweeper extends Context.Service<
  BotSweeper,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/assistant/BotSweeper") {}

function toEpochMillis(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return DateTime.toEpochMillis(value);
}

function isTopLevelActiveThread(shell: OrchestrationV2ThreadShell, botThreadId: ThreadId): boolean {
  return (
    shell.id !== botThreadId &&
    shell.deletedAt === null &&
    shell.archivedAt === null &&
    shell.lineage.relationshipToParent !== "subagent" &&
    shell.lineage.sideChat !== true
  );
}

function isSupervisedTopLevelThread(
  shell: OrchestrationV2ThreadShell,
  settings: Pick<
    ServerSettings,
    "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
  >,
): boolean {
  if (settings.botThreadId === null) return false;
  // Supervision lanes are monitored by the watchdog as their own target kind.
  if (isBotLaneThreadId(shell.id)) return false;
  if (!isTopLevelActiveThread(shell, settings.botThreadId)) return false;
  if (settings.botExcludedThreadIds.includes(shell.id)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id);
}

/** Whether a monitor wake about this pull request backs the source. */
function monitorSourceCoversPullRequest(
  source: MonitorNotificationSource,
  key: ReturnType<typeof normalizeThreadPullRequestKey>,
): boolean {
  return [source.pullRequest, ...(source.otherPullRequests ?? [])].some(
    (stamp) => stamp !== undefined && threadPullRequestKeysEqual(key, stamp),
  );
}

function actionableIssuesForPullRequest(pr: PullRequestListEntry): ReadonlyArray<string> {
  const issues: Array<string> = [];
  if (pr.checksState === "failing") issues.push("CI checks failing");
  if (pr.mergeability === "conflicting") issues.push("merge conflicts");
  if (pr.reviewDecision === "changes-requested") issues.push("changes requested");
  return issues;
}

function formatOrphanPrWake(
  botName: string,
  items: ReadonlyArray<ActionableOrphanPullRequest>,
  autoRemediate: boolean,
): string {
  const guidance = autoRemediate
    ? "Launch or reuse a worktree thread on the PR branch (`t3_thread_launch` / `t3_thread_send`) to inspect and remediate these issues, then report back to the user."
    : "Inspect the PR with `pull_request_read` and report the issues to the user for direction.";
  const lines = items.map(
    ({ project, pr, issues }) =>
      `- ${pr.repository}#${pr.number} "${pr.title}" (${pr.url}, projectId: ${project.id}, branch: \`${pr.headBranch}\`): ${issues.join(", ")}.`,
  );
  return [
    `${effectiveBotName(botName)} PR auto-discovery found authored pull request(s) needing attention (now watched):`,
    "",
    ...lines,
    "",
    guidance,
  ].join("\n");
}

function formatStaleRunWake(
  botName: string,
  items: ReadonlyArray<StaleThreadCandidate>,
  environmentId: Parameters<typeof formatThreadLink>[0]["environmentId"],
): string {
  const lines = items.map(({ thread, elapsedMinutes }) => {
    const link = formatThreadLink({ environmentId, threadId: thread.id }, thread.title);
    return `- ${link} (${thread.id}): Running with no activity for ${elapsedMinutes} minutes. Inspect with \`t3_thread_read\` to see if it is stalled, then recover or alert the user.`;
  });
  return [
    `${effectiveBotName(botName)} stale run watchdog detected potentially stalled thread(s):`,
    "",
    ...lines,
  ].join("\n");
}

function sameOptionalModelSelection(
  left: ModelSelection | null,
  right: ModelSelection | null,
): boolean {
  if (left === null && right === null) return true;
  return left !== null && right !== null && modelSelectionsEqual(left, right);
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const pullRequestWatches = yield* PullRequestWatchService.PullRequestWatchService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const botService = yield* BotService.BotService;
  const watchdog = yield* Effect.serviceOption(BotWatchdogService.BotWatchdogService);
  const laneService = yield* Effect.serviceOption(
    BotSupervisionLaneService.BotSupervisionLaneService,
  );
  const issueTriage = yield* Effect.serviceOption(BotIssueTriageService.BotIssueTriageService);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const random = yield* SecureRandom.SecureRandom;

  const autoAttachedWatches = new Set<string>();
  const alertedStaleRuns = new Set<string>();
  const unlinkingPullRequests = new Set<string>();
  const charterSyncMutex = yield* Semaphore.make(1);
  let latestCharterSettings: ServerSettings | null = null;
  let lastSnapshot: SettingsSnapshot | null = null;

  const unlinkMergedBotPullRequests = Effect.fn("BotSweeper.unlinkMergedBotPullRequests")(
    function* (botThreadId: ThreadId, links: ReadonlyArray<ThreadPullRequestLink>) {
      const pending: Array<{
        readonly unlinkKey: string;
        readonly key: ReturnType<typeof normalizeThreadPullRequestKey>;
      }> = [];
      // Read only the live runs and their monitor wakes, not the whole Bot thread history.
      let activeMonitorSources: ReadonlyArray<MonitorNotificationSource> | null | undefined;
      const readActiveMonitorSources = Effect.gen(function* () {
        const active = yield* projections.getThreadRecords(botThreadId, ["runs"], {
          runStatuses: NON_TERMINAL_RUN_STATUSES,
        });
        if (active.runs.length === 0) return [] as ReadonlyArray<MonitorNotificationSource>;
        const messages = yield* projections.getThreadRecords(botThreadId, ["messages"], {
          messageIds: active.runs.map((run) => run.userMessageId),
          monitorNotificationsOnly: true,
        });
        const byId = new Map(messages.messages.map((message) => [message.id, message]));
        return active.runs.flatMap((run) => {
          const source = byId.get(run.userMessageId)?.notification?.source;
          return source?.kind === "monitor" ? [source] : [];
        });
      }).pipe(Effect.orElseSucceed(() => null));
      for (const link of visibleThreadPullRequests(links)) {
        // Leave watched links until PullRequestWatchReactor ends the watch and wakes Bot.
        if (link.snapshot?.state !== "merged" || link.watch !== undefined) continue;
        const key = normalizeThreadPullRequestKey(link);
        // A wake queued when the watch ended may still wait behind Bot's busy run. Unlinking now
        // would make its monitor stamp stale and cancel it; prune again once that run ends.
        if (link.endedWatch !== undefined) {
          if (activeMonitorSources === undefined) {
            activeMonitorSources = yield* readActiveMonitorSources;
          }
          // A failed read keeps the link so a later sweep can re-check it.
          if (
            activeMonitorSources === null ||
            activeMonitorSources.some((source) => monitorSourceCoversPullRequest(source, key))
          ) {
            continue;
          }
        }
        const unlinkKey = `${botThreadId}\0${threadPullRequestKeyOf(key)}`;
        if (unlinkingPullRequests.has(unlinkKey)) continue;
        unlinkingPullRequests.add(unlinkKey);
        pending.push({ unlinkKey, key });
      }
      if (pending.length === 0) return;
      yield* Effect.forEach(
        pending,
        ({ unlinkKey, key }) =>
          Effect.gen(function* () {
            const uuid = yield* random.uuidV4().pipe(Effect.orDie);
            yield* engine
              .dispatch({
                type: "thread.pull-request.unlink",
                commandId: CommandId.make(`server:bot-pr-unlink:${botThreadId}:${uuid}`),
                threadId: botThreadId,
                ...key,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("unlinking merged Bot pull request failed", {
                        botThreadId,
                        pullRequest: threadPullRequestKeyOf(key),
                        cause,
                      }),
                ),
              );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                unlinkingPullRequests.delete(unlinkKey);
              }),
            ),
          ),
        { discard: true },
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const { unlinkKey } of pending) {
              unlinkingPullRequests.delete(unlinkKey);
            }
          }),
        ),
      );
    },
  );

  const pruneMergedBotPullRequests = Effect.fn("BotSweeper.pruneMergedBotPullRequests")(function* (
    botThreadId: ThreadId,
    shell?: OrchestrationV2ThreadShell,
  ) {
    const botShell =
      shell ??
      (yield* projections.getThreadShell(botThreadId).pipe(Effect.orElseSucceed(() => null)));
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
      return;
    }
    yield* unlinkMergedBotPullRequests(botThreadId, threadPullRequestsOf(botShell));
  });

  const resolveBotWorkspaceDir = Effect.fnUntraced(function* (
    settings?: ServerSettings,
    knownShell?: OrchestrationV2ThreadShell | null,
  ) {
    const botThreadId = settings?.botThreadId ?? null;
    const botShell =
      knownShell !== undefined
        ? knownShell
        : botThreadId !== null
          ? yield* projections.getThreadShell(botThreadId).pipe(Effect.orElseSucceed(() => null))
          : null;
    if (botShell?.worktreePath != null && botShell.worktreePath.length > 0) {
      return botShell.worktreePath;
    }
    const scratchRoot = yield* managedFolders.scratchRoot;
    return Option.isSome(scratchRoot)
      ? path.join(scratchRoot.value, BOT_FOLDER)
      : path.resolve(config.baseDir, BOT_FOLDER);
  });

  const syncCharterIfNeeded = Effect.fn("BotSweeper.syncCharterIfNeeded")(function* () {
    yield* charterSyncMutex.withPermit(
      Effect.gen(function* () {
        const settings = latestCharterSettings;
        if (settings === null || !settings.botEnabled) return;
        const botWorkspaceDir = yield* resolveBotWorkspaceDir(settings);
        const agentsPath = path.join(botWorkspaceDir, "AGENTS.md");
        const existing = yield* fileSystem.readFileString(agentsPath).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot charter read failed", { agentsPath, cause }).pipe(
                  Effect.as(undefined),
                ),
          ),
        );
        // The workspace owns AGENTS.md; never create it before BotService initializes the workspace.
        if (existing === null || existing === undefined) return;
        const expected = buildBotAgentsMd({
          botName: settings.botName,
          globalSupervision: settings.botGlobalSupervision,
          autoRemediate: settings.botAutoRemediate,
          customInstructions: settings.botCustomInstructions,
        });
        if (existing === expected) return;
        if (latestCharterSettings !== settings) return;
        yield* fileSystem
          .writeFileString(agentsPath, expected)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot live charter sync failed", { agentsPath, cause }),
            ),
          );
      }),
    );
  });

  const dispatchMonitorWake = Effect.fn("BotSweeper.dispatchMonitorWake")(function* (input: {
    readonly botThreadId: ThreadId;
    readonly kind: "pr-discovery" | "stale-runs";
    readonly outcome: "updated" | "failed";
    readonly summary: string;
    readonly text: string;
  }) {
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-${input.kind}:${input.botThreadId}:${uuid}`),
        threadId: input.botThreadId,
        messageId: MessageId.make(`message:bot-${input.kind}:${input.botThreadId}:${uuid}`),
        text: input.text,
        notification: {
          source: { kind: "monitor" },
          outcome: input.outcome,
          summary: TrimmedNonEmptyString.make(input.summary),
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("dispatching Bot sweeper wake failed", {
                botThreadId: input.botThreadId,
                kind: input.kind,
                cause,
              }),
        ),
      );
  });

  // Untraced: runs on every settings update; skips immediately when Bot settings are unchanged.
  const syncSettings = Effect.fnUntraced(function* (settings: ServerSettings) {
    latestCharterSettings = settings;
    const prevSnapshot = lastSnapshot;
    const nextBotName = effectiveBotName(settings.botName);
    lastSnapshot = {
      botEnabled: settings.botEnabled,
      botThreadId: settings.botThreadId,
      botName: nextBotName,
      botModelSelection: settings.botModelSelection,
      botLaneModelSelection: settings.botLaneModelSelection,
    };

    if (Option.isSome(issueTriage)) {
      yield* issueTriage.value.syncSettings(settings).pipe(Effect.ignore);
    }

    if (
      settings.botEnabled &&
      (prevSnapshot === null || !prevSnapshot.botEnabled || settings.botThreadId === null)
    ) {
      yield* botService.ensure({}).pipe(Effect.ignore);
    }

    if (settings.botEnabled) {
      yield* syncCharterIfNeeded();
    }

    if (settings.botThreadId !== null) {
      const botThreadId = settings.botThreadId;
      if (prevSnapshot !== null && prevSnapshot.botThreadId !== botThreadId) {
        yield* pruneMergedBotPullRequests(botThreadId);
      }
      const nameChanged = prevSnapshot !== null && prevSnapshot.botName !== nextBotName;
      const modelSettingChanged =
        prevSnapshot !== null
          ? !sameOptionalModelSelection(prevSnapshot.botModelSelection, settings.botModelSelection)
          : settings.botModelSelection !== null;
      const laneModelSettingChanged =
        prevSnapshot !== null
          ? !sameOptionalModelSelection(
              prevSnapshot.botLaneModelSelection,
              settings.botLaneModelSelection,
            )
          : settings.botLaneModelSelection !== null;
      if (laneModelSettingChanged && Option.isSome(laneService)) {
        yield* laneService.value.syncLaneModels().pipe(Effect.ignore);
      }

      if (nameChanged || modelSettingChanged) {
        const botShell = yield* projections
          .getThreadShell(botThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (botShell === null || botShell.deletedAt === null) {
          if (nameChanged) {
            const nextTitle = TrimmedNonEmptyString.make(nextBotName);
            if (botShell === null || botShell.title !== nextTitle) {
              const uuid = yield* random.uuidV4().pipe(Effect.orDie);
              yield* engine
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`server:bot-title:${botThreadId}:${uuid}`),
                  threadId: botThreadId,
                  title: nextTitle,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("Bot live title sync failed", {
                          botThreadId,
                          cause,
                        }),
                  ),
                );
            }
          }

          if (modelSettingChanged) {
            let targetModelSelection = settings.botModelSelection;
            if (targetModelSelection === null && botShell !== null) {
              const registry = providerRegistry;
              if (Option.isSome(registry)) {
                targetModelSelection = BotService.resolveBotModelSelection({
                  settings,
                  providers: yield* registry.value.getProviders,
                  projectId: botShell.projectId,
                  now: DateTime.toEpochMillis(yield* DateTime.now),
                });
              }
            }
            if (
              targetModelSelection !== null &&
              (botShell === null ||
                !modelSelectionsEqual(botShell.modelSelection, targetModelSelection))
            ) {
              const commandType =
                botShell !== null
                  ? modelSelectionCommandType(botShell.providerInstanceId, targetModelSelection)
                  : ("thread.model-selection.set" as const);
              const uuid = yield* random.uuidV4().pipe(Effect.orDie);
              yield* engine
                .dispatch({
                  type: commandType,
                  commandId: CommandId.make(`server:bot-model:${botThreadId}:${uuid}`),
                  threadId: botThreadId,
                  modelSelection: targetModelSelection,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("Bot live model sync failed", {
                          botThreadId,
                          cause,
                        }),
                  ),
                );
            }
            if (
              Option.isSome(laneService) &&
              targetModelSelection !== null &&
              botShell !== null &&
              modelSelectionsEqual(botShell.modelSelection, targetModelSelection)
            ) {
              yield* laneService.value.syncLaneModels().pipe(Effect.ignore);
            }
          }
        }
      }
    }
  });

  const sweepAuthoredPullRequests = Effect.fn("BotSweeper.sweepAuthoredPullRequests", {
    attributes: routineSpan,
  })(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled || settings.botThreadId === null) {
      return;
    }
    if (!(yield* backgroundPolicy.shouldRunHostWork)) return;

    const botThreadId = settings.botThreadId;
    const botShell = yield* projections
      .getThreadShell(botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    // A deleted or archived Bot thread has nothing to supervise, and watching it would fail.
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) return;
    // Merged links are pruned even with global supervision off; it only gates discovery below.
    yield* pruneMergedBotPullRequests(botThreadId, botShell);
    if (!settings.botGlobalSupervision) return;

    const botWorkspaceDir = path.resolve(yield* resolveBotWorkspaceDir(settings, botShell));
    const projectShells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
    const candidateProjects = projectShells.filter(
      (project) =>
        project.repositoryIdentity != null &&
        path.resolve(project.workspaceRoot) !== botWorkspaceDir,
    );
    if (candidateProjects.length === 0) return;

    const snapshot = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(Effect.orElseSucceed(() => null));
    const activeThreads =
      snapshot === null
        ? []
        : snapshot.threads.filter(
            (thread) => thread.deletedAt === null && thread.archivedAt === null,
          );

    const actionableOrphanPrs: Array<ActionableOrphanPullRequest> = [];

    yield* pullRequests.withSharedProjectReads(
      Effect.forEach(
        candidateProjects,
        (project) =>
          Effect.gen(function* () {
            const listed = yield* pullRequests
              .list(
                {
                  projectId: project.id,
                  state: "open",
                  involvement: "authored",
                  limit: PR_DISCOVERY_LIMIT,
                },
                project.workspaceRoot,
              )
              .pipe(Effect.orElseSucceed(() => null));
            if (listed === null) return;

            for (const pr of listed.entries) {
              if (pr.state !== "open" || pr.isDraft === true) continue;
              const repoLower = pr.repository.toLowerCase();
              const prKey = `${project.id}:${repoLower}#${pr.number}`;

              const alreadyWatched = activeThreads.some((thread) =>
                threadPullRequestsOf(thread).some(
                  (link) =>
                    link.watch != null &&
                    link.repository.toLowerCase() === repoLower &&
                    link.number === pr.number,
                ),
              );
              if (alreadyWatched) {
                continue;
              }

              const matchingBranchThread = activeThreads
                .filter(
                  (thread) =>
                    thread.projectId === project.id &&
                    thread.branch === pr.headBranch &&
                    isSupervisedTopLevelThread(thread, settings),
                )
                .toSorted(
                  (left, right) =>
                    (toEpochMillis(right.updatedAt) ?? 0) - (toEpochMillis(left.updatedAt) ?? 0),
                )[0];

              if (matchingBranchThread !== undefined) {
                const attachKey = `${matchingBranchThread.id}:${prKey}`;
                if (autoAttachedWatches.has(attachKey)) continue;
                yield* pullRequestWatches
                  .setWatching({
                    threadId: matchingBranchThread.id,
                    projectId: project.id,
                    target: { url: pr.url },
                    watching: true,
                  })
                  .pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        autoAttachedWatches.add(attachKey);
                      }),
                    ),
                    Effect.ignore,
                  );
                continue;
              }

              const orphanAttachKey = `${botThreadId}:${prKey}`;
              if (autoAttachedWatches.has(orphanAttachKey)) continue;
              const attached = yield* pullRequestWatches
                .setWatching({
                  threadId: botThreadId,
                  projectId: project.id,
                  target: { url: pr.url },
                  watching: true,
                })
                .pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      autoAttachedWatches.add(orphanAttachKey);
                    }),
                  ),
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
              if (!attached) continue;

              const issues = actionableIssuesForPullRequest(pr);
              if (issues.length > 0) {
                actionableOrphanPrs.push({ project, pr, issues });
              }
            }
          }),
        { discard: true },
      ),
    );

    if (actionableOrphanPrs.length > 0) {
      const summary =
        actionableOrphanPrs.length === 1
          ? `Discovered PR ${actionableOrphanPrs[0]!.pr.repository}#${actionableOrphanPrs[0]!.pr.number} needing attention`
          : `Discovered ${actionableOrphanPrs.length} authored PRs needing attention`;
      yield* dispatchMonitorWake({
        botThreadId,
        kind: "pr-discovery",
        outcome: "failed",
        summary,
        text: formatOrphanPrWake(settings.botName, actionableOrphanPrs, settings.botAutoRemediate),
      });
    }
  });

  const sweepStaleRuns = Effect.fn("BotSweeper.sweepStaleRuns", {
    attributes: routineSpan,
  })(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null || !settings.botEnabled || settings.botThreadId === null) {
      return;
    }
    // The dedicated watchdog supersedes this legacy 5-minute stale-run sweep.
    if (Option.isSome(watchdog)) return;
    if (!(yield* backgroundPolicy.shouldRunHostWork)) return;

    const botThreadId = settings.botThreadId;
    const botShell = yield* projections
      .getThreadShell(botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
      return;
    }

    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const snapshot = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(Effect.orElseSucceed(() => null));
    if (snapshot === null) return;

    const activeRunningKeys = new Set<string>();
    const newlyStale: Array<StaleThreadCandidate> = [];

    for (const shell of snapshot.threads) {
      if (!isSupervisedTopLevelThread(shell, settings)) continue;
      const isRunning = shell.status === "running" || shell.activityRunStatus === "running";
      if (!isRunning) continue;

      const activeRunKey = shell.activeRunId ?? shell.latestRunId ?? "active";
      const staleKey = `${shell.id}:${activeRunKey}`;
      activeRunningKeys.add(staleKey);

      if (shell.pendingRuntimeRequest !== null) continue;
      if (shell.blockedOnThreadWait === true) continue;
      if ((shell.pendingBackgroundTasks?.length ?? 0) > 0) continue;

      const lastActivityAt =
        toEpochMillis(shell.updatedAt) ?? toEpochMillis(shell.activityRunStartedAt);
      if (lastActivityAt === null) continue;
      const elapsedMs = now - lastActivityAt;
      if (elapsedMs < STALE_RUN_THRESHOLD_MS) continue;
      if (alertedStaleRuns.has(staleKey)) continue;

      newlyStale.push({
        thread: shell,
        staleKey,
        elapsedMinutes: Math.floor(elapsedMs / 60_000),
      });
    }

    for (const key of alertedStaleRuns) {
      if (!activeRunningKeys.has(key)) {
        alertedStaleRuns.delete(key);
      }
    }

    if (newlyStale.length === 0) return;
    for (const item of newlyStale) {
      alertedStaleRuns.add(item.staleKey);
    }

    const environmentId = yield* environment.getEnvironmentId;
    const summary =
      newlyStale.length === 1
        ? `Supervised thread "${newlyStale[0]!.thread.title}" may be stalled`
        : `${newlyStale.length} supervised threads may be stalled`;
    yield* dispatchMonitorWake({
      botThreadId,
      kind: "stale-runs",
      outcome: "updated",
      summary,
      text: formatStaleRunWake(settings.botName, newlyStale, environmentId),
    });
  });

  const runPeriodicLoop = (
    name: string,
    interval: Duration.Input,
    tick: () => Effect.Effect<void>,
  ) =>
    Effect.forever(
      Effect.sleep(interval).pipe(
        Effect.andThen(tick()),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(`${name} tick failed`, { cause }),
        ),
      ),
    );

  const start: BotSweeper["Service"]["start"] = Effect.fn("BotSweeper.start")(function* () {
    const initial = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (initial !== null) {
      latestCharterSettings = initial;
      const initialName = effectiveBotName(initial.botName);
      lastSnapshot = {
        botEnabled: initial.botEnabled,
        botThreadId: initial.botThreadId,
        botName: initialName,
        botModelSelection: initial.botModelSelection,
        botLaneModelSelection: initial.botLaneModelSelection,
      };
      if (initial.botEnabled) {
        yield* forkParked(syncCharterIfNeeded());
      }
      if (initial.botEnabled && initial.botThreadId === null) {
        yield* forkParked(botService.ensure({}).pipe(Effect.ignore));
      }
      if (Option.isSome(issueTriage)) {
        // Starting the watermark may read the tracker, so do not hold up service activation.
        yield* forkParked(issueTriage.value.syncSettings(initial).pipe(Effect.ignore));
      }
    }

    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        const botThreadId = lastSnapshot?.botThreadId ?? null;
        if (botThreadId === null || event.threadId !== botThreadId) {
          return Effect.void;
        }
        // A merged wake holds its PR link until its run ends; prune as soon as it does.
        if (event.type === "run.updated") {
          return isTerminalRunStatus(event.payload.status)
            ? pruneMergedBotPullRequests(botThreadId)
            : Effect.void;
        }
        if (
          event.type === "thread.model-selection-updated" ||
          event.type === "thread.provider-switched"
        ) {
          return Option.isSome(laneService) ? laneService.value.syncLaneModels() : Effect.void;
        }
        if (
          event.type !== "thread.pull-request-link-updated" &&
          event.type !== "thread.pull-request-synced"
        ) {
          return Effect.void;
        }
        if (
          event.type === "thread.pull-request-synced" &&
          (event.payload.deletedAt !== null || event.payload.archivedAt !== null)
        ) {
          return Effect.void;
        }
        const links =
          event.type === "thread.pull-request-link-updated"
            ? [event.payload]
            : threadPullRequestsOf(event.payload);
        return unlinkMergedBotPullRequests(botThreadId, links);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot merged pull request unlink stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(serverSettings.streamChanges, (settings) => syncSettings(settings)).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot live settings sync stream failed", { cause }),
        ),
      ),
    );
    // Subscribe first, then prune existing links so no update lands in the gap.
    if (initial?.botThreadId != null) {
      const botThreadId = initial.botThreadId;
      yield* forkParked(
        pruneMergedBotPullRequests(botThreadId).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot startup merged pull request prune failed", {
                  botThreadId,
                  cause,
                }),
          ),
        ),
      );
      if (initial.botEnabled && Option.isSome(laneService)) {
        yield* forkParked(
          laneService.value
            .syncLaneModels()
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Bot startup lane model sync failed", { cause }),
              ),
            ),
        );
      }
    }
    yield* forkParked(
      runPeriodicLoop(
        "Bot authored PR auto-discovery",
        PR_SWEEP_INTERVAL,
        sweepAuthoredPullRequests,
      ),
    );
    yield* forkParked(
      runPeriodicLoop("Bot stale run watchdog", STALE_RUN_SWEEP_INTERVAL, sweepStaleRuns),
    );
    yield* forkParked(
      runPeriodicLoop(
        "Bot new issue triage",
        ISSUE_TRIAGE_SWEEP_INTERVAL,
        Option.isSome(issueTriage)
          ? () =>
              Effect.gen(function* () {
                const added = yield* issueTriage.value.sweepNewIssues();
                if (added > 0 && Option.isSome(laneService)) {
                  yield* laneService.value.notifyOverviewChanged();
                }
              })
          : () => Effect.void,
      ),
    );
  });

  return BotSweeper.of({ start });
});

export const layer = Layer.effect(BotSweeper, make);
