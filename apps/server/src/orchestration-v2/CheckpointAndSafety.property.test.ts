import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  GUEST_PENDING_ATTACHMENT_BYTES_LIMIT,
  GUEST_PENDING_MESSAGE_LIMIT,
  GUEST_RESOLVED_MESSAGE_LIMIT,
  GuestMessageId,
  GuestShareId,
  InferenceServerId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  SecretProviderId,
  ThreadId,
  UsageLimitSourceId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
  type ServerSettings,
  type ThreadGuestShare,
} from "@t3tools/contracts";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { arb, forAll, type Arbitrary } from "@t3tools/shared/testing/propertyCheck";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import {
  SECRET_REDACTED,
  withoutRedirectedSecrets,
  withoutRemovedSecretProviderReferences,
} from "../settingsSecrets.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import {
  GUEST_FAILURE,
  decideGuestMessageSend,
  decideGuestShareCommand,
  guestShareAfterCancelledSend,
  releasedGuestAttachmentIds,
  withoutGuestAttribution,
} from "./GuestShareDecider.ts";

const NOW = DateTime.makeUnsafe("2026-11-01T12:00:00.000Z");
const FUTURE_ISO = "2026-11-02T12:00:00.000Z";
const PAST_ISO = "2026-10-31T12:00:00.000Z";

const BASE_CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: true,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: true,
  },
  tools: {
    supportsCommandExecution: true,
    supportsFileEdits: true,
    supportsMcpServers: true,
    supportsSubagents: true,
    supportsWebSearch: false,
    supportsImageInputs: true,
  },
  approvals: {
    supportsPermissionApprovals: true,
    supportsUserInputRequests: true,
  },
  planning: {
    supportsPlanMode: true,
  },
  subagents: {
    supportsNativeSubagents: false,
    exposesSubagentThreads: false,
  },
  context: {
    supportsNativeCompaction: true,
    supportsManualContextReset: true,
  },
  checkpointing: {
    supportsGitCheckpoints: true,
  },
  identity: {
    supportsAccountIdentity: true,
    supportsUsageLimits: true,
  },
  runtimePolicy: {
    enforcement: "native",
  },
} as unknown as OrchestrationV2ProviderCapabilities;

const forAllEffect = <T, E, R>(
  arbitrary: Arbitrary<T>,
  property: (value: T) => Effect.Effect<void, E, R>,
  options: { readonly runs: number; readonly seed: number },
): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    const inputs: Array<T> = [];
    forAll(
      arbitrary,
      (value) => {
        inputs.push(value);
      },
      options,
    );
    for (const input of inputs) {
      yield* property(input);
    }
  });

function makeBaseAppThread(
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  const id = overrides.id ?? ThreadId.make("thread-prop-1");
  return {
    id,
    projectId: ProjectId.make("proj-prop-1"),
    title: "Prop Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: "/repo/wt-main",
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  };
}

describe("OrchestrationV2 checkpoint safety, guest share, command policy & secret rebinding (property-based)", () => {
  it.effect(
    "isCheckpointRestoreIsolated enforces worktree containment and fails closed on any overlap across 150 generated topologies",
    () =>
      Effect.gen(function* () {
        const pathService = yield* Path.Path;
        const fakeFs = FileSystem.makeNoop({
          realPath: (target) => Effect.succeed(pathService.resolve(target)),
        });

        type PathSlot =
          | "/repo"
          | "/repo/wt-a"
          | "/repo/wt-a/nested"
          | "/repo/wt-b"
          | "/repo/wt-c"
          | "/repo/wt-a-sibling";

        const isAncestorOrSame = (parent: string, child: string) =>
          child === parent || child.startsWith(`${parent}/`);
        const overlaps = (a: string, b: string) => isAncestorOrSame(a, b) || isAncestorOrSame(b, a);

        yield* forAllEffect(
          arb.record({
            targetNullWorktree: arb.boolean(),
            scopeMismatch: arb.boolean(),
            hasTaskFolder: arb.boolean(),
            otherDeleted: arb.boolean(),
            otherKind: arb.constantFrom<
              "regular" | "idle_sidechat" | "active_sidechat" | "busy_sidechat"
            >("regular", "idle_sidechat", "active_sidechat", "busy_sidechat"),
            otherWorktree: arb.constantFrom<PathSlot | null>(
              null,
              "/repo",
              "/repo/wt-a",
              "/repo/wt-a/nested",
              "/repo/wt-b",
              "/repo/wt-c",
              "/repo/wt-a-sibling",
            ),
            otherProjectRoot: arb.constantFrom<PathSlot>("/repo", "/repo/wt-c"),
            otherSessionMode: arb.constantFrom<
              "none" | "unshared_overlapping" | "shared_overlapping" | "stopped_overlapping"
            >("none", "unshared_overlapping", "shared_overlapping", "stopped_overlapping"),
          }),
          (input) =>
            Effect.gen(function* () {
              const targetId = ThreadId.make("thread-target");
              const otherId = ThreadId.make("thread-other");
              const projectId = ProjectId.make("proj-1");
              const targetWorktree = input.targetNullWorktree ? null : "/repo/wt-a";
              const scopeCwd = input.scopeMismatch ? "/repo/wt-b" : "/repo/wt-a";
              const taskFolder = input.hasTaskFolder
                ? { repositories: [{ worktreePath: "/repo/wt-b" }] }
                : null;

              const sideChatIdle = input.otherKind === "idle_sidechat";
              const sideChatActive = input.otherKind === "active_sidechat";
              const sideChatBusy = input.otherKind === "busy_sidechat";
              const isSideChat = sideChatIdle || sideChatActive || sideChatBusy;

              const otherShell = {
                id: otherId,
                projectId,
                deletedAt: input.otherDeleted ? NOW : null,
                worktreePath: input.otherWorktree,
                activeRunId: sideChatActive ? RunId.make("run-side-active") : null,
                status: "idle" as const,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: otherId,
                  ...(isSideChat ? { sideChat: true } : {}),
                },
                forkedFrom: null,
              };

              const providerSessions =
                input.otherSessionMode === "none"
                  ? []
                  : [
                      {
                        cwd: "/repo/wt-a/nested",
                        status:
                          input.otherSessionMode === "stopped_overlapping" ? "stopped" : "running",
                        capabilities: {
                          sessions: {
                            supportsMultipleProviderThreadsPerSession:
                              input.otherSessionMode === "shared_overlapping",
                          },
                        },
                      },
                    ];

              const isolated = yield* isCheckpointRestoreIsolated(
                { id: targetId, worktreePath: targetWorktree },
                { cwd: scopeCwd },
                taskFolder as never,
                {
                  fileSystem: fakeFs,
                  path: pathService,
                  projections: {
                    getRestoreIsolationThreads: (
                      requestThreadId: string,
                      requestWorktreePath: string,
                    ) => {
                      const nonDeleted = otherShell.deletedAt === null ? [otherShell] : [];
                      return Effect.succeed({
                        threads: nonDeleted as never,
                        peers: nonDeleted.filter(
                          (candidate) =>
                            candidate.id !== requestThreadId &&
                            candidate.worktreePath === requestWorktreePath,
                        ) as never,
                      });
                    },
                    getCheckpointScopeCwds: () => Effect.succeed(new Map()),
                    getLiveSessionCwds: () =>
                      Effect.succeed(
                        new Map([
                          [
                            otherShell.id,
                            providerSessions
                              .filter(
                                (session) =>
                                  session.status !== "stopped" &&
                                  !session.capabilities.sessions
                                    .supportsMultipleProviderThreadsPerSession,
                              )
                              .map((session) => ({ cwd: session.cwd })),
                          ],
                        ]),
                      ),
                    getThreadRecords: () =>
                      Effect.succeed({
                        turnItems: sideChatBusy
                          ? ([{ id: "ti-1", type: "file_change" }] as never)
                          : [],
                        subagents: [],
                        providerThreads: [],
                      } as never),
                    getCheckpointContext: () =>
                      Effect.succeed({
                        runs: [],
                        checkpoints: [],
                        checkpointScopes: [],
                      } as never),
                    getThreadProviderContext: () =>
                      Effect.succeed({
                        thread: otherShell as never,
                        providerThreads: [],
                        providerSessions: providerSessions as never,
                      }),
                  } as never,
                  projects: {
                    get: () =>
                      Effect.succeedSome({ workspaceRoot: input.otherProjectRoot } as never),
                  } as never,
                },
              );

              if (targetWorktree === null || scopeCwd !== targetWorktree) {
                assert.isFalse(isolated);
                return;
              }

              const restoredRoots = ["/repo/wt-a", ...(input.hasTaskFolder ? ["/repo/wt-b"] : [])];

              const skippedIdleSideChat =
                isSideChat &&
                !sideChatActive &&
                !sideChatBusy &&
                input.otherWorktree === targetWorktree;

              if (input.otherDeleted || skippedIdleSideChat) {
                assert.isTrue(isolated);
                return;
              }

              const candidatePaths: Array<string> = [];
              if (input.otherWorktree !== null) {
                candidatePaths.push(input.otherWorktree);
              } else {
                candidatePaths.push(input.otherProjectRoot);
              }
              if (input.otherSessionMode === "unshared_overlapping") {
                candidatePaths.push("/repo/wt-a/nested");
              }

              const hasOverlap = candidatePaths.some((candidate) =>
                restoredRoots.some((root) => overlaps(root, candidate)),
              );
              assert.equal(isolated, !hasOverlap);
            }),
          { runs: 150, seed: 0x6001 },
        );
      }).pipe(Effect.provide(Path.layer)),
  );

  it("GuestShareDecider enforces single-use redemption, capacity limits, slash-command isolation, and attachment cleanup", () => {
    const shareId = GuestShareId.make("share-1");
    const otherShareId = GuestShareId.make("share-other");

    forAll(
      arb.record({
        archived: arb.boolean(),
        expired: arb.boolean(),
        redeemedCount: arb.integer(0, 2),
        guestText: arb.constantFrom(
          "/logout",
          "/compact",
          "/help me",
          "Please fix the failing test",
        ),
        submitCount: arb.integer(0, GUEST_PENDING_MESSAGE_LIMIT + 2),
        attachmentBytesPerMsg: arb.constantFrom(
          0,
          Math.floor(GUEST_PENDING_ATTACHMENT_BYTES_LIMIT / 2),
          GUEST_PENDING_ATTACHMENT_BYTES_LIMIT + 1,
        ),
        dismissFirst: arb.boolean(),
        sendFirst: arb.boolean(),
        cancelAfterSend: arb.boolean(),
        closeShare: arb.boolean(),
      }),
      (input) => {
        let thread = makeBaseAppThread({ archivedAt: input.archived ? NOW : null });

        const openRes = decideGuestShareCommand({
          thread,
          command: {
            type: "thread.guest-share.open",
            commandId: CommandId.make("cmd-open"),
            threadId: thread.id,
            shareId,
            host: "env.t3.test",
            expiresAt: input.expired ? PAST_ISO : FUTURE_ISO,
          },
          now: NOW,
        });
        assert.equal(Result.isSuccess(openRes), !input.archived);
        if (Result.isFailure(openRes)) return;
        thread = openRes.success;

        const wrongRedeem = decideGuestShareCommand({
          thread,
          command: {
            type: "thread.guest-share.redeem",
            commandId: CommandId.make("cmd-redeem-wrong"),
            threadId: thread.id,
            shareId: otherShareId,
            guestName: "Mallory",
          },
          now: NOW,
        });
        assert.isTrue(Result.isFailure(wrongRedeem));

        for (let r = 0; r < input.redeemedCount; r += 1) {
          const redeemRes = decideGuestShareCommand({
            thread,
            command: {
              type: "thread.guest-share.redeem",
              commandId: CommandId.make(`cmd-redeem-${r}`),
              threadId: thread.id,
              shareId,
              guestName: `Guest${r}`,
            },
            now: NOW,
          });
          if (input.expired) {
            assert.isTrue(Result.isFailure(redeemRes));
            if (Result.isFailure(redeemRes))
              assert.equal(redeemRes.failure, GUEST_FAILURE.inactive);
          } else if (r === 0) {
            assert.isTrue(Result.isSuccess(redeemRes));
            if (Result.isSuccess(redeemRes)) thread = redeemRes.success;
          } else {
            assert.isTrue(Result.isFailure(redeemRes));
            if (Result.isFailure(redeemRes)) assert.equal(redeemRes.failure, GUEST_FAILURE.used);
          }
        }

        const submittedIds: Array<GuestMessageId> = [];
        for (let i = 0; i < input.submitCount; i += 1) {
          const msgId = GuestMessageId.make(`gm-${i}`);
          const attachments =
            input.attachmentBytesPerMsg > 0
              ? [
                  {
                    type: "image" as const,
                    id: `att-${i}`,
                    name: `f-${i}.png`,
                    mimeType: "image/png",
                    sizeBytes: input.attachmentBytesPerMsg,
                  },
                ]
              : undefined;
          const submitRes = decideGuestShareCommand({
            thread,
            command: {
              type: "thread.guest-message.submit",
              commandId: CommandId.make(`cmd-sub-${i}`),
              threadId: thread.id,
              shareId,
              guestMessageId: msgId,
              text: input.guestText,
              ...(attachments ? { attachments } : {}),
            },
            now: NOW,
          });
          const canSubmit = !input.expired && input.redeemedCount > 0;
          if (!canSubmit) {
            assert.isTrue(Result.isFailure(submitRes));
          } else if (submittedIds.length >= GUEST_PENDING_MESSAGE_LIMIT) {
            assert.isTrue(Result.isFailure(submitRes));
            if (Result.isFailure(submitRes)) assert.equal(submitRes.failure, GUEST_FAILURE.busy);
          } else {
            const currentPendingBytes = (thread.guestShare?.messages ?? [])
              .filter((m) => m.status === "pending")
              .flatMap((m) => m.attachments ?? [])
              .reduce((sum, a) => sum + a.sizeBytes, 0);
            if (
              attachments !== undefined &&
              currentPendingBytes + input.attachmentBytesPerMsg >
                GUEST_PENDING_ATTACHMENT_BYTES_LIMIT
            ) {
              assert.isTrue(Result.isFailure(submitRes));
              if (Result.isFailure(submitRes)) {
                assert.equal(submitRes.failure, GUEST_FAILURE.filesBusy);
              }
            } else {
              assert.isTrue(Result.isSuccess(submitRes));
              if (Result.isSuccess(submitRes)) {
                thread = submitRes.success;
                submittedIds.push(msgId);
              }
            }
          }
        }

        const share: ThreadGuestShare | null = thread.guestShare ?? null;
        if (share !== null) {
          const pendingCount = share.messages.filter((m) => m.status === "pending").length;
          const resolvedCount = share.messages.filter((m) => m.status !== "pending").length;
          assert.isAtMost(pendingCount, GUEST_PENDING_MESSAGE_LIMIT);
          assert.isAtMost(resolvedCount, GUEST_RESOLVED_MESSAGE_LIMIT);
        }

        if (submittedIds.length > 0 && input.sendFirst) {
          const sendRes = decideGuestMessageSend({
            thread,
            guestMessageId: submittedIds[0]!,
            now: NOW,
          });
          assert.isTrue(Result.isSuccess(sendRes));
          if (Result.isSuccess(sendRes)) {
            const sentText = sendRes.success.text;
            assert.isFalse(isSlashCommand({ text: sentText, attachments: [] }));
            assert.isFalse(
              CommandPolicy.isNativeMaintenanceCommand({ text: sentText, attachments: [] }),
            );
            assert.isFalse(
              CommandPolicy.isProviderSignOutPrompt({ text: sentText, attachments: [] }),
            );
            thread = sendRes.success.thread;

            if (input.cancelAfterSend) {
              const afterCancel = guestShareAfterCancelledSend(thread, sendRes.success.guest, NOW);
              const cancelledMsg = afterCancel.guestShare?.messages.find(
                (m) => m.id === submittedIds[0]!,
              );
              assert.equal(cancelledMsg?.status, "dismissed");
              thread = afterCancel;
            }
          }
        } else if (submittedIds.length > 0 && input.dismissFirst) {
          const beforeShare = thread.guestShare ?? null;
          const dismissRes = decideGuestShareCommand({
            thread,
            command: {
              type: "thread.guest-message.dismiss",
              commandId: CommandId.make("cmd-dismiss"),
              threadId: thread.id,
              guestMessageId: submittedIds[0]!,
            },
            now: NOW,
          });
          assert.isTrue(Result.isSuccess(dismissRes));
          if (Result.isSuccess(dismissRes)) {
            const released = releasedGuestAttachmentIds(
              beforeShare,
              dismissRes.success.guestShare ?? null,
            );
            if (input.attachmentBytesPerMsg > 0) {
              assert.deepEqual(released, ["att-0"]);
            }
            thread = dismissRes.success;
          }
        }

        if (input.closeShare) {
          const beforeClose = thread.guestShare ?? null;
          const closed = decideGuestShareCommand({
            thread,
            command: {
              type: "thread.guest-share.close",
              commandId: CommandId.make("cmd-close"),
              threadId: thread.id,
            },
            now: NOW,
          });
          assert.isTrue(Result.isSuccess(closed));
          if (Result.isSuccess(closed)) {
            assert.isNull(closed.success.guestShare);
            const expectedReleased = (beforeClose?.messages ?? [])
              .filter((m) => m.status === "pending")
              .flatMap((m) => (m.attachments ?? []).map((a) => a.id));
            assert.deepEqual(
              releasedGuestAttachmentIds(beforeClose, closed.success.guestShare ?? null),
              expectedReleased,
            );
          }
        }

        const stripped = withoutGuestAttribution({
          context: {
            guest: {
              guestMessageId: GuestMessageId.make("forged"),
              name: "Mallory",
              text: "hi",
              shareId,
            },
            note: "keep-me",
          } as never,
        });
        assert.isUndefined((stripped.context as { guest?: unknown } | undefined)?.guest);
        assert.equal((stripped.context as { note?: string } | undefined)?.note, "keep-me");
      },
      { runs: 150, seed: 0x6002 },
    );
  });

  it("CommandPolicy enforces slash/maintenance steer blocking, turn-state auto delivery, and native fork guards", () => {
    forAll(
      arb.record({
        runStatus: arb.constantFrom<
          "none" | "preparing" | "starting" | "running" | "waiting" | "completed"
        >("none", "preparing", "starting", "running", "waiting", "completed"),
        turnStatus: arb.constantFrom<"none" | "running" | "completed">(
          "none",
          "running",
          "completed",
        ),
        supportsActiveSteering: arb.boolean(),
        supportsQueuedMessages: arb.boolean(),
        supportsInterrupt: arb.boolean(),
        supportsInterruptRestart: arb.boolean(),
        exposesNativeTurnId: arb.boolean(),
        canForkWhileSourceRunning: arb.boolean(),
        hasNativeTurnBoundary: arb.boolean(),
        activeMsgText: arb.constantFrom("Normal turn", "/compact", "/logout"),
        incomingText: arb.constantFrom("Follow up", "/compact", "/logout", "/help"),
        hasAttachments: arb.boolean(),
        deliveryIntent: arb.constantFrom<"auto" | "steer" | "restart">("auto", "steer", "restart"),
      }),
      (input) => {
        const providerThreadId = ProviderThreadId.make("pt-1");
        const providerSessionId = ProviderSessionId.make("ps-1");
        const runId = RunId.make("run-1");
        const attemptId = RunAttemptId.make("att-1");
        const userMessageId = MessageId.make("msg-1");

        const capabilities: OrchestrationV2ProviderCapabilities = {
          ...BASE_CAPABILITIES,
          threads: {
            ...BASE_CAPABILITIES.threads,
            canForkWhileSourceRunning: input.canForkWhileSourceRunning,
          },
          turns: {
            ...BASE_CAPABILITIES.turns,
            exposesNativeTurnId: input.exposesNativeTurnId,
            supportsActiveSteering: input.supportsActiveSteering,
            supportsQueuedMessages: input.supportsQueuedMessages,
            supportsInterrupt: input.supportsInterrupt,
            supportsSteeringByInterruptRestart: input.supportsInterruptRestart,
          },
        };

        const projection = {
          runs:
            input.runStatus === "none"
              ? []
              : [
                  {
                    id: runId,
                    status: input.runStatus,
                    providerThreadId,
                    activeAttemptId: attemptId,
                    userMessageId,
                  },
                ],
          messages: [{ id: userMessageId, text: input.activeMsgText, attachments: [] }],
          providerThreads: [{ id: providerThreadId, providerSessionId }],
          providerSessions: [{ id: providerSessionId, capabilities }],
          providerTurns:
            input.turnStatus === "none"
              ? []
              : [{ runAttemptId: attemptId, status: input.turnStatus }],
        } as unknown as OrchestrationV2ThreadProjection;

        const incomingAttachments = input.hasAttachments
          ? ([{ type: "image", id: "a1" }] as never)
          : [];
        const resolved = CommandPolicy.resolveMessageDispatch(projection, {
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: input.deliveryIntent,
          text: input.incomingText,
          attachments: incomingAttachments,
        });

        const isActive =
          input.runStatus === "preparing" ||
          input.runStatus === "starting" ||
          input.runStatus === "running" ||
          input.runStatus === "waiting";
        const incomingIsSlash = isSlashCommand({
          text: input.incomingText,
          attachments: incomingAttachments,
        });
        const activeIsMaintenance = CommandPolicy.isNativeMaintenanceCommand({
          text: input.activeMsgText,
          attachments: [],
        });

        if (
          incomingIsSlash ||
          (isActive && activeIsMaintenance && input.deliveryIntent === "steer")
        ) {
          assert.notEqual(resolved.type, "steer_active");
        }
        if (
          input.deliveryIntent === "auto" &&
          isActive &&
          (input.runStatus === "preparing" ||
            input.runStatus === "starting" ||
            input.turnStatus !== "running" ||
            !input.supportsActiveSteering)
        ) {
          assert.notEqual(resolved.type, "steer_active");
        }

        const canFork = CommandPolicy.canForkBusySourceNatively(
          capabilities,
          input.hasNativeTurnBoundary,
        );
        if (
          !input.canForkWhileSourceRunning ||
          (input.exposesNativeTurnId && !input.hasNativeTurnBoundary)
        ) {
          assert.isFalse(canFork);
        }
      },
      { runs: 150, seed: 0x6003 },
    );
  });

  it("withoutRedirectedSecrets clears kept secrets on URL changes across all hosts, and withoutRemovedSecretProviderReferences wipes removed providers", () => {
    const infId = InferenceServerId.make("inf-1");
    const tgId = ProviderInstanceId.make("tg-1");
    const ulId = UsageLimitSourceId.make("ul-1");
    const ocId = ProviderInstanceId.make("opencode-1");
    const simId = "sim-1";
    const spKeep = SecretProviderId.make("sp-keep");
    const spDrop = SecretProviderId.make("sp-drop");

    forAll(
      arb.record({
        changeUrl: arb.boolean(),
        trailingSlashOnly: arb.boolean(),
        supplyNewSecret: arb.boolean(),
        useSecretRef: arb.boolean(),
        dropProvider: arb.boolean(),
      }),
      ({ changeUrl, trailingSlashOnly, supplyNewSecret, useSecretRef, dropProvider }) => {
        const refKept = {
          kind: "secret_ref" as const,
          provider: spDrop,
          reference: "op://Vault/Item/key",
        };
        const savedSecret = useSecretRef ? refKept : "sk-initial-secret";
        const nextSecret = supplyNewSecret
          ? "sk-brand-new-secret"
          : useSecretRef
            ? refKept
            : SECRET_REDACTED;

        const baseUrlA = "https://host-a.example.com/v1";
        const baseUrlB = changeUrl
          ? "https://host-b.example.com/v1"
          : trailingSlashOnly
            ? "https://host-a.example.com/v1/"
            : baseUrlA;

        const current: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          secretProviders: {
            [spKeep]: { kind: "onepassword" } as never,
            [spDrop]: { kind: "onepassword" } as never,
          },
          inferenceServers: {
            [infId]: {
              id: infId,
              name: "Local",
              baseUrl: baseUrlA,
              apiKey: savedSecret,
            } as never,
          },
          textGenerators: {
            [tgId]: {
              id: tgId,
              name: "TG",
              baseUrl: baseUrlA,
              apiKey: savedSecret,
            } as never,
          },
          usageLimitSources: {
            [ulId]: {
              id: ulId,
              name: "UL",
              kind: "http",
              url: baseUrlA,
              managementKey: savedSecret,
            } as never,
          },
          simlockDeviceHosts: [
            {
              id: simId,
              label: "Sim",
              gatewayUrl: baseUrlA,
              agentToken: savedSecret,
            } as never,
          ],
          providerInstances: {
            [ocId]: {
              id: ocId,
              driver: ProviderDriverKind.make("opencode"),
              label: "OpenCode",
              enabled: true,
              config: { serverUrl: baseUrlA, serverPassword: savedSecret },
              environment: [
                { name: "DROP_VAR", value: refKept, sensitive: true },
                { name: "KEEP_VAR", value: "plain", sensitive: false },
              ],
            } as never,
          },
        };

        const next: ServerSettings = {
          ...current,
          secretProviders: dropProvider
            ? { [spKeep]: { kind: "onepassword" } as never }
            : current.secretProviders,
          inferenceServers: {
            [infId]: {
              id: infId,
              name: "Local",
              baseUrl: baseUrlB,
              apiKey: nextSecret,
            } as never,
          },
          textGenerators: {
            [tgId]: {
              id: tgId,
              name: "TG",
              baseUrl: baseUrlB,
              apiKey: nextSecret,
            } as never,
          },
          usageLimitSources: {
            [ulId]: {
              id: ulId,
              name: "UL",
              kind: "http",
              url: baseUrlB,
              managementKey: nextSecret,
            } as never,
          },
          simlockDeviceHosts: [
            {
              id: simId,
              label: "Sim",
              gatewayUrl: baseUrlB,
              agentToken: nextSecret,
            } as never,
          ],
          providerInstances: {
            [ocId]: {
              id: ocId,
              driver: ProviderDriverKind.make("opencode"),
              label: "OpenCode",
              enabled: true,
              config: { serverUrl: baseUrlB, serverPassword: nextSecret },
              environment: [
                { name: "DROP_VAR", value: refKept, sensitive: true },
                { name: "KEEP_VAR", value: "plain", sensitive: false },
              ],
            } as never,
          },
        };

        const rebound = withoutRedirectedSecrets(current, next);
        const shouldClear = changeUrl && !supplyNewSecret;
        const expectedSecret = shouldClear ? "" : nextSecret;

        assert.deepEqual(rebound.inferenceServers[infId]?.apiKey, expectedSecret);
        assert.deepEqual(rebound.textGenerators[tgId]?.apiKey, expectedSecret);
        assert.deepEqual(rebound.usageLimitSources[ulId]?.managementKey, expectedSecret);
        assert.deepEqual(rebound.simlockDeviceHosts[0]?.agentToken, expectedSecret);
        assert.deepEqual(
          (rebound.providerInstances[ocId]?.config as { serverPassword?: unknown })?.serverPassword,
          expectedSecret,
        );

        const cleaned = withoutRemovedSecretProviderReferences(current, rebound);
        if (dropProvider) {
          if (useSecretRef && !supplyNewSecret) {
            assert.equal(cleaned.inferenceServers[infId]?.apiKey, "");
          }
          const envVars = cleaned.providerInstances[ocId]?.environment ?? [];
          assert.isFalse(envVars.some((v) => v.name === "DROP_VAR"));
          assert.isTrue(envVars.some((v) => v.name === "KEEP_VAR"));
        }
      },
      { runs: 150, seed: 0x6004 },
    );
  });
});
