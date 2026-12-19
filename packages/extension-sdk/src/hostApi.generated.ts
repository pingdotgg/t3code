// Generated from T3 service schemas by apps/server/scripts/extensionHostApi.ts.
import type { Json } from "./index.ts";

export type Wire1 =
  | "gray"
  | "red"
  | "orange"
  | "amber"
  | "yellow"
  | "lime"
  | "green"
  | "emerald"
  | "teal"
  | "cyan"
  | "sky"
  | "blue"
  | "indigo"
  | "violet"
  | "purple"
  | "fuchsia"
  | "pink"
  | "rose";

export type Wire2 = string | undefined;

export type Wire3 = { readonly kind: "emoji"; readonly emoji: string };

export type Wire4 = { readonly kind: "monogram"; readonly text: string; readonly color: Wire1 };

export type Wire6 = unknown | undefined;

export type Wire7 =
  | globalThis.ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
  | { readonly [x: string]: unknown };

export type Wire5 = {
  readonly provider?: Wire6;
  readonly instanceId?: Wire6;
  readonly model: unknown;
  readonly options?: Wire7 | null | undefined;
};

export type Wire8 = "local" | "worktree";

export type Wire9 = boolean | undefined;

export type Wire11 = string | undefined;

export type Wire10 = {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly icon: "play" | "test" | "lint" | "configure" | "build" | "debug";
  readonly runOnWorktreeCreate: boolean;
  readonly runOnSettle?: Wire9;
  readonly stopOnSettle?: Wire9;
  readonly async?: Wire9;
  readonly previewUrl?: Wire11;
  readonly autoOpenPreview?: Wire9;
};

export type Wire13 = "user" | "agent" | "system";

export type Wire14 = "web" | "mobile" | "mcp" | "provider" | "server";

export type Wire15 = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export type Wire16 = "default" | "plan";

export type Wire17 = {
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
};

export type Wire19 = "manual" | "created" | "agent" | "stack" | "stack-dismissed";

export type Wire21 = "open" | "closed" | "merged";

export type Wire22 = number | undefined;

export type Wire20 = {
  readonly state: Wire21;
  readonly title: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly isDraft: boolean;
  readonly updatedAt: string | null;
  readonly syncedAt: string;
  readonly closedAt?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
  readonly author?:
    | {
        readonly isBot?: Wire9;
        readonly login: string;
        readonly name: string | null;
        readonly avatarUrl: string | null;
      }
    | null
    | undefined;
  readonly additions?: Wire22;
  readonly deletions?: Wire22;
  readonly changedFiles?: Wire22;
  readonly reviewDecision?: "approved" | "changes-requested" | "review-required" | null | undefined;
  readonly checksState?: "passing" | "failing" | "pending" | null | undefined;
  readonly mergeability?: "mergeable" | "conflicting" | "unknown" | undefined;
  readonly rebaseRequired?: Wire9;
};

export type Wire23 = {
  readonly kind: "native";
  readonly id: string;
  readonly number: number;
  readonly url: string;
  readonly base: string;
  readonly layers: globalThis.ReadonlyArray<{
    readonly number: number;
    readonly headBranch: string;
    readonly state: Wire21;
  }>;
};

export type Wire25 = string | undefined;

export type Wire24 =
  | {
      readonly startedAt: string;
      readonly headSha: string | null;
      readonly failedChecks: globalThis.ReadonlyArray<string>;
      readonly passed: boolean;
      readonly passedChecks?: globalThis.ReadonlyArray<string> | undefined;
      readonly owedChecks?: globalThis.ReadonlyArray<string> | undefined;
      readonly awaitingApproval?: globalThis.ReadonlyArray<string> | undefined;
      readonly approvalAnnounced?: Wire9;
      readonly remarksThrough: string;
      readonly remarkIds: globalThis.ReadonlyArray<string>;
      readonly conflicting: boolean;
      readonly rebaseRequired?: Wire9;
      readonly mergeQueueRemovalId?: string | null | undefined;
      readonly wakes: number;
      readonly awaitingBaseline?: "all" | "checks" | undefined;
      readonly checksAwaitedSince?: string | null | undefined;
      readonly checksPending?: Wire9;
      readonly pushedAt?: Wire25;
      readonly until?: "merged" | undefined;
      readonly stoppedAt?: Wire25;
    }
  | undefined;

export type Wire18 = {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly repositoryWebUrl?: Wire11;
  readonly source: Wire19;
  readonly reviewTarget?: Wire9;
  readonly linkedAt: string;
  readonly snapshot: Wire20 | null;
  readonly stack: Wire23 | null;
  readonly watch?: Wire24;
  readonly endedWatch?: Wire24;
};

export type Wire27 = "manual" | "agent";

export type Wire26 = {
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
  readonly projectId: string;
  readonly url: string;
  readonly source: Wire27;
  readonly linkedAt: string;
  readonly displayKey: string;
  readonly title: string;
};

export type Wire28 = {
  readonly parentThreadId: string | null;
  readonly relationshipToParent: "fork" | "subagent" | null;
  readonly rootThreadId: string;
  readonly sideChat?: Wire9;
  readonly sideChatContextThreadId?: Wire11;
  readonly workflowStep?: Wire9;
};

export type Wire29 =
  | { readonly type: "run"; readonly threadId: string; readonly runId: string }
  | { readonly type: "node"; readonly nodeId: string }
  | {
      readonly type: "provider_thread";
      readonly providerThreadId: string;
      readonly providerTurnId?: Wire11;
    }
  | null;

export type Wire30 = "native" | "v1_import" | undefined;

export type Wire32 =
  | "read-only"
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access"
  | undefined;

export type Wire31 =
  | {
      readonly sessionId: string;
      readonly label: string;
      readonly access?: Wire32;
      readonly adopted?: true | undefined;
    }
  | undefined;

export type Wire33 =
  | { readonly environmentId: string; readonly threadId: string; readonly title: string }
  | undefined;

export type Wire34 =
  | {
      readonly environmentId: string;
      readonly runId: string;
      readonly workflow: string;
      readonly step: string;
    }
  | undefined;

export type Wire35 =
  | {
      readonly state: "pending";
      readonly handoffId: string;
      readonly environmentId: string;
      readonly label: string;
      readonly projectId?: Wire11;
      readonly continuationPrompt?: Wire25;
      readonly acceptedAt?: Wire25;
    }
  | {
      readonly state: "departing";
      readonly handoffId: string;
      readonly environmentId: string;
      readonly label: string;
      readonly projectId?: Wire11;
      readonly continuationPrompt?: Wire25;
      readonly confirmingImport?: true;
      readonly sentBundle?: {
        readonly attachmentId: string;
        readonly branch: string | null;
        readonly tip: string;
        readonly snapshot: string;
      };
      readonly sentScratch?: string;
    }
  | {
      readonly state: "departed";
      readonly handoffId: string;
      readonly environmentId: string;
      readonly label: string;
      readonly threadId: string;
    }
  | {
      readonly state: "failed";
      readonly handoffId: string;
      readonly environmentId: string;
      readonly label: string;
      readonly lastError: string;
    }
  | undefined;

export type Wire36 =
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

export type Wire37 =
  | "usage_limit"
  | "provider_error"
  | "transport_error"
  | "permission_error"
  | "validation_error"
  | "unknown";

export type Wire39 = "command" | "file-read" | "file-change" | "mcp-elicitation" | "permission";

export type Wire38 = Wire39 | "dynamic_tool_call" | "user_input" | "auth_refresh";

export type Wire40 = "user" | "assistant" | "system";

export type Wire42 = true | undefined;

export type Wire43 = true | undefined;

export type Wire41 =
  | {
      readonly command?: Wire25;
      readonly itemId?: Wire11;
      readonly sourceThreadId?: Wire11;
      readonly taskId: string;
      readonly description?: Wire11;
      readonly parentTaskId?: Wire11;
      readonly nativeItemId?: Wire11;
      readonly runId?: Wire11;
      readonly awaited?: Wire42;
      readonly needsUserAction?: Wire43;
      readonly needsUserActionAt?: Wire25;
      readonly kind: "subagent";
      readonly providerInstanceId?: string | undefined;
      readonly childThreadId?: Wire11;
    }
  | {
      readonly command?: Wire25;
      readonly itemId?: Wire11;
      readonly sourceThreadId?: Wire11;
      readonly taskId: string;
      readonly description?: Wire11;
      readonly parentTaskId?: Wire11;
      readonly nativeItemId?: Wire11;
      readonly runId?: Wire11;
      readonly awaited?: Wire42;
      readonly needsUserAction?: Wire43;
      readonly needsUserActionAt?: Wire25;
      readonly kind: "command";
    }
  | {
      readonly command?: Wire25;
      readonly itemId?: Wire11;
      readonly sourceThreadId?: Wire11;
      readonly taskId: string;
      readonly description?: Wire11;
      readonly parentTaskId?: Wire11;
      readonly nativeItemId?: Wire11;
      readonly runId?: Wire11;
      readonly awaited?: Wire42;
      readonly needsUserAction?: Wire43;
      readonly needsUserActionAt?: Wire25;
      readonly kind: "monitor";
    }
  | {
      readonly command?: Wire25;
      readonly itemId?: Wire11;
      readonly sourceThreadId?: Wire11;
      readonly taskId: string;
      readonly description?: Wire11;
      readonly parentTaskId?: Wire11;
      readonly nativeItemId?: Wire11;
      readonly runId?: Wire11;
      readonly awaited?: Wire42;
      readonly needsUserAction?: Wire43;
      readonly needsUserActionAt?: Wire25;
      readonly kind: "background_task";
    }
  | {
      readonly command?: Wire25;
      readonly itemId?: Wire11;
      readonly sourceThreadId?: Wire11;
      readonly taskId: string;
      readonly description?: Wire11;
      readonly parentTaskId?: Wire11;
      readonly nativeItemId?: Wire11;
      readonly runId?: Wire11;
      readonly awaited?: Wire42;
      readonly needsUserAction?: Wire43;
      readonly needsUserActionAt?: Wire25;
      readonly kind?: string | undefined;
    };

export type Wire44 = {
  readonly objective: string;
  readonly status:
    | "active"
    | "paused"
    | "blocked"
    | "usage_limited"
    | "budget_limited"
    | "complete";
  readonly resumeOnWake?: true | undefined;
  readonly tokensUsed?: Wire22;
  readonly tokenBudget?: number | null | undefined;
  readonly timeUsedSeconds?: Wire22;
  readonly checks?: Wire22;
  readonly lastCheck?: Wire25;
};

export type Wire45 = {
  readonly requestId?: Wire11;
  readonly runId: string;
  readonly resetAt: string;
  readonly autoResume: boolean;
  readonly snooze?: Wire9;
};

export type Wire46 = globalThis.ReadonlyArray<string> | undefined;

export type Wire47 = {
  readonly id: string;
  readonly name: string;
  readonly icon?:
    | { readonly kind: "lucide"; readonly name: string; readonly color: Wire1 }
    | Wire3
    | Wire4
    | undefined;
};

export type Wire49 = {
  readonly mcpServers?: { readonly [x: string]: boolean };
  readonly skills?: { readonly [x: string]: boolean };
};

export type Wire48 = Wire49 | undefined;

export type Wire50 =
  | {
      readonly openedAt: number;
      readonly scoredAt?: number | undefined;
      readonly score: number;
      readonly picks: globalThis.ReadonlyArray<{ readonly query: string; readonly at: number }>;
    }
  | null
  | undefined;

export type Wire52 = "renamed" | "unchanged" | "failed";

export type Wire51 = {
  readonly status: Wire52;
  readonly message?: Wire25;
  readonly requestId: string;
  readonly completedAt: string;
};

export type Wire12 = {
  readonly createdBy: Wire13;
  readonly creationSource: Wire14;
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly modelSelection: Wire5;
  readonly runtimeMode: Wire15;
  readonly interactionMode: Wire16;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly linkedPullRequest?: Wire17 | null | undefined;
  readonly pullRequests?: globalThis.ReadonlyArray<Wire18> | undefined;
  readonly branchPullRequest?: Wire17 | null | undefined;
  readonly issues?: globalThis.ReadonlyArray<Wire26> | undefined;
  readonly lineage: Wire28;
  readonly forkedFrom: Wire29 | null;
  readonly activeProviderThreadId: string | null;
  readonly historyOrigin?: Wire30;
  readonly linkOrigin?: Wire31;
  readonly delegatedFrom?: Wire33;
  readonly workflowRun?: Wire34;
  readonly handoff?: Wire35;
  readonly latestRunId: string | null;
  readonly latestRunRequestedAt?: string | null | undefined;
  readonly latestRunStartedAt?: string | null | undefined;
  readonly latestRunCompletedAt?: string | null | undefined;
  readonly latestRunStopRequested?: Wire9;
  readonly latestRunBackgroundWake?: Wire9;
  readonly latestRunQuiet?: Wire9;
  readonly activeRunId: string | null;
  readonly activityRunStartedAt?: string | null | undefined;
  readonly activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null | undefined;
  readonly blockedOnThreadWait?: Wire9;
  readonly handoffBlocked?: true | undefined;
  readonly status: "idle" | Wire36;
  readonly lastError?: string | null | undefined;
  readonly lastErrorClass?: Wire37 | null | undefined;
  readonly lastErrorCode?: string | null | undefined;
  readonly usageLimitResetAt?: string | null | undefined;
  readonly pendingRuntimeRequest: {
    readonly id: string;
    readonly kind: Wire38;
    readonly createdAt: string;
    readonly blocking?: Wire9;
    readonly userOnly?: Wire9;
  } | null;
  readonly pendingGuestMessageCount?: Wire22;
  readonly latestVisibleMessage: {
    readonly id: string;
    readonly role: Wire40;
    readonly text: string;
    readonly updatedAt: string;
  } | null;
  readonly latestUserMessageAt: string | null;
  readonly latestUserAuthoredMessageAt?: string | null | undefined;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingBackgroundTasks?: globalThis.ReadonlyArray<Wire41> | undefined | undefined;
  readonly runningSubagentCount?: Wire22;
  readonly providerInstanceHistory?: globalThis.ReadonlyArray<string> | undefined | undefined;
  readonly goal?: Wire44 | null | undefined;
  readonly itemCount: number;
  readonly visibleItemCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: string | null;
  readonly unsettledAt?: string | null | undefined;
  readonly snoozedUntil?: string | null | undefined;
  readonly snoozedAt?: string | null | undefined;
  readonly limitRecovery?: Wire45 | null | undefined;
  readonly pinnedAt?: string | null | undefined;
  readonly autoSettleDisabledAt?: string | null | undefined;
  readonly pinOrderKey?: string | null | undefined;
  readonly activeOrderKey?: string | null | undefined;
  readonly activeOrderAt?: string | null | undefined;
  readonly tags?: Wire46;
  readonly group?: Wire47 | null | undefined;
  readonly toolOverrides?: Wire48;
  readonly lastVisitedAt?: string | null | undefined;
  readonly opens?: Wire50;
  readonly titleRegeneration?:
    | { readonly requestId: string; readonly startedAt: string }
    | null
    | undefined;
  readonly lastTitleRegeneration?: Wire51 | null | undefined;
  readonly deletedAt: string | null;
};

export type Wire55 = {
  readonly role: string;
  readonly name?: string;
  readonly value?: string;
  readonly description?: string;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null;
  readonly state?: {
    readonly active?: Wire9;
    readonly busy?: Wire9;
    readonly checked?: "on" | "off" | "mixed" | undefined;
    readonly editable?: Wire9;
    readonly enabled?: Wire9;
    readonly expanded?: Wire9;
    readonly focused?: Wire9;
    readonly selected?: Wire9;
    readonly visible?: Wire9;
  };
  readonly actions?: globalThis.ReadonlyArray<string>;
  readonly children: globalThis.ReadonlyArray<Wire55>;
};

export type Wire54 = {
  readonly type: "image";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly source?:
    | {
        readonly kind: "snap-shot";
        readonly capturedAt: string;
        readonly appName: string;
        readonly windowTitle: string;
        readonly accessibleText?: string | undefined;
        readonly accessibility?:
          | { readonly format: "flat-text"; readonly text: string; readonly truncated: boolean }
          | {
              readonly format: "element-tree";
              readonly coordinateSpace: "captured-image";
              readonly imageSize: { readonly width: number; readonly height: number };
              readonly truncated: boolean;
              readonly root: Wire55;
            }
          | undefined;
        readonly appIdentifier?: string | undefined;
        readonly appIconDataUrl?: string | undefined;
      }
    | undefined;
};

export type Wire56 = {
  readonly type: "file";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly source?: { readonly _tag: "pasted-text" } | undefined;
  readonly fullSizeBytes?: number;
};

export type Wire53 =
  | Wire54
  | Wire56
  | {
      readonly type: string;
      readonly id: string;
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
    };

export type Wire57 = string | undefined;

export type Wire59 = string | undefined;

export type Wire58 =
  | { readonly type: "root"; readonly branch?: Wire59 }
  | { readonly type: "existing_worktree"; readonly worktreePath: string; readonly branch?: Wire59 }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly branch?: Wire59;
      readonly startFromOrigin?: Wire9;
      readonly repositories?: globalThis.ReadonlyArray<{ readonly path: string }> | undefined;
      readonly discoveredOptional?: Wire9;
    }
  | undefined;

export type Wire61 = "strong" | "weak" | "none";

export type Wire60 = {
  readonly driver: string;
  readonly nativeId: string | null;
  readonly strength: Wire61;
  readonly fingerprint?: Wire11;
  readonly ordinal?: Wire22;
};

export type Wire62 =
  | {
      readonly environmentId: string;
      readonly threadId: string;
      readonly label: string;
      readonly title?: Wire25;
      readonly runId?: Wire11;
      readonly stoppedThere?: Wire9;
      readonly stopCount?: Wire22;
    }
  | undefined;

export type Wire63 = Wire5 | undefined;

export type Wire64 = string | undefined;

export type Wire65 = number | undefined;

export type Wire66 = {
  readonly cursorStoreCwd?: Wire11;
  readonly modelSelection?: Wire63;
  readonly title?: string | null | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly itemIdentityVersion?: 2 | undefined;
  readonly forkHeadMessageId?: Wire11;
  readonly claudeAttachmentBudget?:
    | { readonly bytesUsed: number; readonly pagesUsed: number }
    | undefined;
  readonly claudeDeliveredAppContext?: { readonly [x: string]: string } | undefined;
};

export type Wire67 = Wire60 | undefined;

export type Wire68 =
  | {
      readonly usedTokens: number;
      readonly maxTokens?: number | null | undefined;
      readonly inputTokens?: Wire22;
      readonly cachedInputTokens?: Wire22;
      readonly outputTokens?: Wire22;
      readonly reasoningOutputTokens?: Wire22;
      readonly promptCacheTtlMs?: Wire65;
      readonly autoCompactThreshold?: Wire65;
      readonly promptCacheExpiresAt?: Wire25;
      readonly updatedAt: string;
    }
  | undefined;

export type Wire69 = globalThis.ReadonlyArray<string> | undefined;

export type Wire70 = { readonly inputTokens: number; readonly outputTokens: number } | undefined;

export type Wire72 = "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel";

export type Wire71 = Wire72 | undefined;

export type Wire74 = { readonly [x: string]: unknown };

export type Wire73 = Wire74 | undefined;

export type Wire78 = "completed" | "failed" | "cancelled" | "updated" | "unknown";

export type Wire77 = {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly watchStartedAt: string;
  readonly headSha: string | null;
  readonly watchEnded?: Wire9;
  readonly section?:
    | { readonly text: string; readonly outcome: Wire78; readonly summary: string }
    | undefined;
};

export type Wire76 =
  | {
      readonly kind: "delegated_task";
      readonly taskIds: globalThis.ReadonlyArray<string>;
      readonly childThreadId?: Wire11;
    }
  | { readonly kind: "background_task"; readonly work: "subagent"; readonly childThreadId?: Wire11 }
  | { readonly kind: "background_command" }
  | { readonly kind: "subagent"; readonly childThreadId?: Wire11 }
  | { readonly kind: "command" }
  | {
      readonly kind: "monitor";
      readonly pullRequest?: Wire77 | undefined;
      readonly otherPullRequests?: globalThis.ReadonlyArray<Wire77> | undefined;
    }
  | { readonly kind: "background_task" }
  | { readonly kind: "system"; readonly launchedThreadId?: Wire11 }
  | { readonly kind?: string | undefined };

export type Wire75 =
  | {
      readonly source: Wire76;
      readonly sourceRunId?: Wire11;
      readonly outcome: Wire78;
      readonly summary: string;
      readonly detail?: Wire25;
    }
  | undefined;

export type Wire79 =
  | { readonly environmentId: string; readonly threadId: string; readonly title: string }
  | undefined;

export type Wire80 = "beforeCacheExpires" | "onReturn" | undefined;

export type Wire81 =
  | {
      readonly version: 1;
      readonly guest?:
        | {
            readonly guestMessageId: string;
            readonly name: string;
            readonly text: string;
            readonly shareId?: Wire11;
          }
        | undefined;
      readonly records: globalThis.ReadonlyArray<unknown>;
    }
  | undefined;

export type Wire82 =
  | { readonly [x: string]: { readonly width: number; readonly height: number } }
  | undefined;

export type Wire83 = string | null;

export type Wire84 = "draft" | "active" | "completed" | "superseded";

export type Wire85 = true | undefined;

export type Wire86 = {
  readonly id: string;
  readonly text: string;
  readonly status: "pending" | "running" | "completed";
  readonly durationAnchorAt?: Wire25;
  readonly durationMs?: Wire22;
};

export type Wire88 = {
  readonly cursor: string;
  readonly itemCount: number;
  readonly lastOrdinal: number;
  readonly deferredTurn?: true;
};

export type Wire89 = "browser" | "computer" | undefined;

export type Wire90 =
  | {
      readonly _tag: "website";
      readonly pageUrl: string;
      readonly faviconUrl?: string | undefined;
      readonly faviconUrlDark?: string | undefined;
    }
  | {
      readonly _tag: "native-app";
      readonly app:
        | { readonly _tag: "app-id"; readonly appId: string }
        | { readonly _tag: "display-name"; readonly displayName: string };
    }
  | {
      readonly _tag: "themed-logo";
      readonly logoUrl: string;
      readonly logoUrlDark?: string | undefined;
    }
  | undefined;

export type Wire91 =
  | {
      readonly key: string;
      readonly name: string;
      readonly kind: "browser" | "computer" | "integration";
      readonly icon?: Wire90;
    }
  | undefined;

export type Wire92 = string | null;

export type Wire93 = string | null;

export type Wire94 = string | null;

export type Wire95 = string | null;

export type Wire96 = Wire60 | null;

export type Wire97 = string | null;

export type Wire98 =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type Wire99 = string | null;

export type Wire100 = string | null;

export type Wire101 = string | null;

export type Wire87 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "notification";
  readonly source: Wire76;
  readonly sourceRunId?: Wire11;
  readonly outcome: Wire78;
  readonly summary: string;
  readonly detail?: Wire25;
  readonly detailTruncated?: Wire9;
};

export type Wire102 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly createdBy: Wire13;
  readonly creationSource: Wire14;
  readonly type: "user_message";
  readonly messageId: string;
  readonly scheduledTaskId?: Wire11;
  readonly senderThreadId?: Wire11;
  readonly linkedSender?: Wire79;
  readonly idleCompaction?: Wire80;
  readonly workflowScript?: Wire9;
  readonly freshContext?: Wire9;
  readonly inputIntent: "turn_start" | "queued_turn" | "steer" | "promoted_queued_to_steer";
  readonly text: string;
  readonly textOmitted?: true;
  readonly context?: Wire81;
  readonly attachments: globalThis.ReadonlyArray<Wire53>;
  readonly modelSwitch?: { readonly from: Wire5; readonly to: Wire5 } | undefined;
};

export type Wire103 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "assistant_message";
  readonly phase?: "commentary" | "partial_answer" | "final_answer" | undefined;
  readonly delivery?: "async" | undefined;
  readonly messageId: string;
  readonly text: string;
  readonly textOmitted?: true;
  readonly attachments?: globalThis.ReadonlyArray<Wire53> | undefined;
  readonly mediaSizes?: Wire82;
  readonly streaming: boolean;
};

export type Wire104 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "reasoning";
  readonly text: string;
  readonly textOmitted?: true;
  readonly streaming: boolean;
};

export type Wire105 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "proposed_plan";
  readonly planId: string;
  readonly markdown: string;
  readonly streaming: boolean;
};

export type Wire106 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "todo_list";
  readonly planId: string;
  readonly steps: globalThis.ReadonlyArray<Wire86>;
  readonly explanation?: Wire25;
};

export type Wire108 = { readonly [x: string]: globalThis.ReadonlyArray<Wire54 | Wire56> };

export type Wire107 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "user_input_request";
  readonly requestId: string;
  readonly questions: globalThis.ReadonlyArray<{
    readonly id: string;
    readonly header: string;
    readonly question: string;
    readonly options: globalThis.ReadonlyArray<{
      readonly label: string;
      readonly description: string;
      readonly value?: Wire25;
      readonly preview?: Wire25;
    }>;
    readonly multiSelect?: Wire9;
    readonly minSelections?: Wire65;
    readonly allowCustomAnswer?: Wire9;
    readonly initialAnswer?: Wire25;
    readonly required?: Wire9;
  }>;
  readonly questionAnswer?:
    | {
        readonly requestId: string;
        readonly questionTextById?: { readonly [x: string]: string } | undefined;
        readonly answers: Wire74;
        readonly attachmentsByQuestionId: Wire108;
      }
    | undefined;
  readonly responseMode?: "message" | undefined;
};

export type Wire109 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "file_change";
  readonly fileName: string;
  readonly additions?: Wire22;
  readonly deletions?: Wire22;
  readonly diffStr?: Wire25;
  readonly oldStr?: Wire25;
  readonly newStr?: Wire25;
  readonly operation?: "create" | "edit" | "delete" | "move" | undefined;
  readonly changes?:
    | globalThis.ReadonlyArray<{
        readonly operation: string;
        readonly path: string;
        readonly oldPath?: Wire11;
        readonly fileType?: Wire11;
        readonly mimeType?: Wire11;
      }>
    | undefined;
};

export type Wire110 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "command_execution";
  readonly input: string;
  readonly description?: Wire25;
  readonly output?: Wire25;
  readonly outputOmitted?: Wire9;
  readonly outputIndicatesFailure?: Wire9;
  readonly exitCode?: number | undefined;
  readonly monitor?: Wire9;
  readonly completionWake?: "always" | undefined;
};

export type Wire111 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "file_search";
  readonly pattern?: Wire25;
  readonly results?:
    | globalThis.ReadonlyArray<{
        readonly fileName: string;
        readonly line?: Wire65;
        readonly column?: Wire65;
        readonly preview?: Wire25;
      }>
    | undefined;
};

export type Wire112 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "web_search";
  readonly patterns?: globalThis.ReadonlyArray<string> | undefined;
  readonly results?:
    | globalThis.ReadonlyArray<{
        readonly title?: Wire25;
        readonly url?: Wire11;
        readonly snippet?: Wire25;
      }>
    | undefined;
};

export type Wire113 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "approval_request";
  readonly requestId: string;
  readonly requestKind: Wire39;
  readonly prompt?: Wire25;
  readonly reason?: Wire25;
  readonly fullAccessOverride?: "ask_rule" | "provider_check" | undefined;
  readonly appName?: Wire25;
  readonly pushHooks?:
    | {
        readonly branch: string;
        readonly files: globalThis.ReadonlyArray<string>;
        readonly commands: globalThis.ReadonlyArray<{
          readonly name: string;
          readonly command: string;
        }>;
      }
    | undefined;
  readonly options?:
    | globalThis.ReadonlyArray<{
        readonly decision: Wire72;
        readonly label: string;
        readonly warning?: Wire11;
        readonly scope?: "project";
      }>
    | undefined;
};

export type Wire115 = {
  readonly path: string;
  readonly kind: string;
  readonly additions: number;
  readonly deletions: number;
};

export type Wire116 = {
  readonly count: number;
  readonly additions: number;
  readonly deletions: number;
};

export type Wire114 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "checkpoint";
  readonly checkpointId: string;
  readonly scopeId: string;
  readonly files: globalThis.ReadonlyArray<Wire115>;
  readonly filesTotal?: Wire116;
  readonly filesOmitted?: true;
};

export type Wire117 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "run_interrupt_request";
  readonly message: string;
  readonly unresponsiveAt?: string;
};

export type Wire118 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "run_interrupt_result";
  readonly message: string;
};

export type Wire119 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "system_notice";
  readonly message: string;
  readonly level?: "info" | "warning" | "error" | undefined;
  readonly mcpSignIn?: { readonly server: string; readonly requested?: true } | undefined;
};

export type Wire121 = {
  readonly class: Wire37;
  readonly message: string;
  readonly code: string | null;
  readonly retryable: boolean | null;
  readonly resetAt?: string | null | undefined;
  readonly verificationUrl?: string;
};

export type Wire120 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "error";
  readonly failure: Wire121;
  readonly retry?:
    | {
        readonly attempt: number;
        readonly maxAttempts: number | null;
        readonly retryDelayMs: number | null;
      }
    | undefined;
};

export type Wire122 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "compaction";
  readonly driver: string | null;
  readonly summary?: Wire25;
  readonly beforeTokenCount?: Wire22;
  readonly afterTokenCount?: Wire22;
};

export type Wire123 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "handoff";
  readonly contextHandoffId: string;
  readonly fromProviderThreadIds: globalThis.ReadonlyArray<string>;
  readonly toProviderThreadId: string;
  readonly fromProviderInstanceIds: globalThis.ReadonlyArray<string>;
  readonly toProviderInstanceId: string;
  readonly fromModelSelections?: globalThis.ReadonlyArray<Wire5> | undefined;
  readonly toModel?: Wire25;
  readonly strategy:
    | "delta_since_target_last_seen"
    | "fork_delta_summary"
    | "full_thread_summary"
    | "checkpoint_summary"
    | "manual_context";
  readonly summary?: Wire25;
};

export type Wire124 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId?: Wire11;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "fork";
  readonly source:
    | { readonly type: "run"; readonly threadId: string; readonly runId: string }
    | { readonly type: "node"; readonly nodeId: string }
    | {
        readonly type: "provider_thread";
        readonly providerThreadId: string;
        readonly providerTurnId?: Wire11;
      };
  readonly targetThreadId: string;
};

export type Wire125 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "thread_created";
  readonly targetThreadId: string;
  readonly targetRunId: string | null;
  readonly targetProviderInstanceId: string;
  readonly targetModel: string;
};

export type Wire126 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "secret_request";
  readonly label: string;
  readonly reason: string;
  readonly url?: Wire25;
  readonly placeholder?: Wire25;
  readonly delivery?: "file" | undefined;
  readonly fields?:
    | globalThis.ReadonlyArray<{
        readonly name: string;
        readonly label: string;
        readonly placeholder?: Wire25;
        readonly secret?: Wire9;
        readonly optional?: Wire9;
      }>
    | undefined;
  readonly secretStatus: "pending" | "saved" | "declined" | "cancelled";
};

export type Wire127 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "link_request";
  readonly url?: Wire11;
  readonly reason: string;
  readonly environmentId?: Wire11;
  readonly label?: Wire25;
  readonly hint?: Wire25;
  readonly requestedAccess?: Wire32;
  readonly linkStatus: "pending" | "linked" | "declined" | "cancelled" | "failed";
  readonly linkedEnvironmentId?: Wire11;
  readonly linkedLabel?: Wire25;
  readonly linkedAccess?: Wire32;
  readonly failure?: Wire25;
};

export type Wire129 = {
  readonly turns: number;
  readonly textTurns: number;
  readonly truncated: boolean;
  readonly entries: globalThis.ReadonlyArray<{
    readonly turn: number;
    readonly type: "user" | "assistant" | "tool";
    readonly tool?: string;
    readonly outcome?: "ok" | "error" | "unfinished";
    readonly durationMs?: number;
    readonly length?: number;
    readonly text?: string;
  }>;
};

export type Wire128 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "feedback_request";
  readonly preview: {
    readonly kind: "bug" | "confusing" | "missing_capability" | "wrong_docs" | "other";
    readonly subject: string;
    readonly expected: string;
    readonly actual: string;
    readonly workaround: string;
    readonly trace: Wire129 | null;
  };
  readonly conversationTrace?: Wire129;
  readonly feedbackStatus: "pending" | "sent" | "declined" | "cancelled";
};

export type Wire130 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "handoff_request";
  readonly environmentId?: Wire11;
  readonly label?: Wire25;
  readonly projectId?: Wire11;
  readonly continuationPrompt?: Wire25;
  readonly handoffStatus: "pending" | "accepted" | "declined" | "cancelled";
  readonly acceptedEnvironmentId?: Wire11;
  readonly acceptedLabel?: Wire25;
  readonly acceptedHandoffId?: Wire11;
  readonly failure?: Wire25;
};

export type Wire131 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "subagent";
  readonly subagentId: string;
  readonly origin: "provider_native" | "app_owned";
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly childThreadId: string | null;
  readonly remoteChild?: Wire62;
  readonly prompt: string;
  readonly progress?: Wire25;
  readonly result: string | null;
  readonly promptOmitted?: true;
  readonly resultOmitted?: true;
};

export type Wire132 = {
  readonly deferredWork?: Wire88;
  readonly toolNonExecutionKind?: Wire25;
  readonly toolSurface?: Wire89;
  readonly toolIcon?: Wire90;
  readonly toolSource?: Wire91;
  readonly id: string;
  readonly threadId: string;
  readonly runId: Wire92;
  readonly nodeId: Wire93;
  readonly providerThreadId: Wire94;
  readonly providerTurnId: Wire95;
  readonly nativeItemRef: Wire96;
  readonly parentItemId: Wire97;
  readonly ordinal: number;
  readonly status: Wire98;
  readonly title: Wire99;
  readonly startedAt: Wire100;
  readonly completedAt: Wire101;
  readonly updatedAt: string;
  readonly type: "dynamic_tool";
  readonly toolName: string | null;
  readonly viewedImagePath?: Wire11;
  readonly input: unknown;
  readonly output?: Wire6;
  readonly outputOmitted?: Wire9;
};

export type Wire133 = {
  readonly threadId: string;
  readonly runId?: Wire11;
  readonly checkpointId?: Wire11;
  readonly turnItemId?: Wire11;
  readonly providerThreadRef?: Wire67;
  readonly providerTurnRef?: Wire67;
};

export type Wire134 =
  | { readonly type: "latest_stable" }
  | { readonly type: "run"; readonly runId: string }
  | { readonly type: "checkpoint"; readonly checkpointId: string };

export type Wire135 = globalThis.ReadonlyArray<{
  readonly provider: string;
  readonly model: string;
}>;

export type Wire136 = {
  readonly [x: string]: {
    readonly hiddenModels?: globalThis.ReadonlyArray<string> | undefined;
    readonly modelOrder?: globalThis.ReadonlyArray<string> | undefined;
  };
};

export type Wire139 = "any-local-files" | "uncommitted-changes" | "tracked-changes";

export type Wire138 = Wire139 | undefined;

export type Wire140 = number | null;

export type Wire142 = number | null;

export type Wire141 = Wire142 | undefined;

export type Wire137 =
  | { readonly mode: "off" }
  | {
      readonly mode: "custom";
      readonly rules: {
        readonly worktreeKeepWhen?: Wire138;
        readonly worktreeAfterDays: Wire140;
        readonly worktreeSettledAfterDays?: Wire141;
        readonly worktreeOnMerge: boolean;
        readonly worktreeOnDelete: boolean;
        readonly worktreeUnchanged: boolean;
      };
    }
  | null;

export type Wire143 = Wire140 | undefined;

export type Wire144 = "turn" | "paragraph";

export type Wire145 = "off" | "on-request" | "auto";

export type Wire148 = { readonly provider: string; readonly reference: string };

export type Wire147 = string | Wire148;

export type Wire146 = Wire147 | undefined;

export type Wire149 = "auto" | "cpu" | string;

export type Wire150 = "never" | "immediately" | "min_2" | "min_5" | "min_10" | "min_15" | "hour_1";

export type Wire151 = globalThis.ReadonlyArray<{
  readonly term: string;
  readonly aliases: globalThis.ReadonlyArray<string>;
}>;

export type Wire152 = Wire5 | null;

export type Wire153 = globalThis.ReadonlyArray<Wire10>;

export type Wire154 = Wire5 | null;

export type Wire155 = Wire5 | null;

export type Wire158 = "repo_conventions" | "conventional_commits" | "custom";

export type Wire157 = {
  readonly mode?: Wire158 | undefined;
  readonly customInstructions?: Wire25;
  readonly followChangeRequestTemplates?: Wire9;
};

export type Wire156 = Wire157 | string;

export type Wire159 = "static" | "semantic" | "custom";

export type Wire161 = "merge" | "squash" | "rebase" | "fast-forward";

export type Wire160 = Wire161 | null;

export type Wire162 = number | null;

export type Wire163 = { readonly [x: string]: { readonly enabled?: boolean } };

export type Wire164 = globalThis.ReadonlyArray<{
  readonly kind?: "ssh";
  readonly id: string;
  readonly label: string;
  readonly target: string;
  readonly identityFile?: Wire11;
  readonly port?: number | undefined;
}>;

export type Wire165 = globalThis.ReadonlyArray<{
  readonly kind: "eas";
  readonly id: string;
  readonly label: string;
  readonly appId?: Wire11;
  readonly accessToken?: Wire147;
  readonly maxSessionMinutes?: number;
  readonly idleMinutes?: number;
  readonly maxConcurrentSessions?: number;
}>;

export type Wire166 = globalThis.ReadonlyArray<{
  readonly kind: "simlock";
  readonly id: string;
  readonly label: string;
  readonly gatewayUrl: string;
  readonly agentToken?: Wire147;
  readonly maxLeases?: number;
  readonly maxLeaseMinutes?: number;
}>;

export type Wire168 = "onReturn" | "beforeCacheExpires" | "off";

export type Wire167 = boolean | Wire168;

export type Wire169 =
  | { readonly kind: "after"; readonly minutes: number }
  | {
      readonly kind: "at";
      readonly day:
        | "today"
        | "tomorrow"
        | "monday"
        | "tuesday"
        | "wednesday"
        | "thursday"
        | "friday"
        | "saturday"
        | "sunday";
      readonly time: string;
    };

export type Wire170 = "balanced" | "performance" | "battery-saver" | "custom";

export type Wire171 = "balanced" | "performance" | "battery-saver";

export type Wire172 = {
  readonly automaticGitFetchInterval?: number;
  readonly providerHealthRefreshInterval?: number;
  readonly hostPowerMonitorActiveInterval?: number;
  readonly hostPowerMonitorIdleInterval?: number;
  readonly pauseWhenHostLocked?: boolean;
  readonly pauseWhenHostLowPower?: boolean;
  readonly pauseWhenClientLowPower?: boolean;
  readonly pauseWhenOnBattery?: boolean;
};

export type Wire173 = number | undefined;

export type Wire174 = "" | "light" | "dark" | "system";

export type Wire175 = {
  readonly driver: string;
  readonly displayName?: Wire11;
  readonly accentColor?: Wire11;
  readonly environment?: globalThis.ReadonlyArray<{
    readonly name: string;
    readonly value?: Wire25;
    readonly sensitive?: Wire9;
    readonly valueRedacted?: boolean;
    readonly secret?: Wire148;
  }>;
  readonly enabled?: boolean;
  readonly usageAccess?: "allowed" | "denied";
  readonly config?: unknown;
};

export type Wire176 = { readonly [x: string]: unknown };

export type Wire177 = {
  readonly kind: "cliproxy" | "http";
  readonly label?: Wire11;
  readonly url: string;
  readonly managementKey?: Wire146;
  readonly enabled?: Wire9;
};

export type Wire178 = {
  readonly kind: "openaiCompatible" | "anthropic";
  readonly label?: Wire11;
  readonly baseUrl: string;
  readonly apiKey?: Wire146;
  readonly enabled?: Wire9;
};

export type Wire179 = number | "unlimited";

export type Wire180 = {
  readonly inputCostPerMillionTokens: number;
  readonly outputCostPerMillionTokens: number;
  readonly cacheReadCostPerMillionTokens?: number;
  readonly cacheWriteCostPerMillionTokens?: number;
};

export type Wire182 = {
  readonly name: string;
  readonly value?: Wire25;
  readonly sensitive?: Wire9;
  readonly valueRedacted?: boolean;
  readonly storedAs?: { readonly server: string; readonly variable: string };
};

export type Wire181 = {
  readonly enabled?: Wire9;
  readonly transport:
    | {
        readonly type: "stdio";
        readonly command: string;
        readonly args?: globalThis.ReadonlyArray<string> | undefined;
        readonly env?: globalThis.ReadonlyArray<Wire182> | undefined;
      }
    | {
        readonly type: "http";
        readonly url: string;
        readonly headers?: globalThis.ReadonlyArray<Wire182> | undefined;
        readonly oauth?: {
          readonly clientId: string;
          readonly issuer?: string;
          readonly tokenEndpoint?: string;
          readonly clientSecret?: {
            readonly value?: Wire25;
            readonly sensitive?: Wire9;
            readonly valueRedacted?: boolean;
            readonly storedAs?: { readonly server: string };
          };
        };
      };
};

export type Wire183 = {
  readonly projectId: string;
  readonly instanceId: string;
  readonly server: "t3-code" | "t3-code-direct";
  readonly tool: string;
};

export type Wire184 = globalThis.ReadonlyArray<string | unknown>;

export type Wire185 = globalThis.ReadonlyArray<{
  readonly term: string;
  readonly aliases: globalThis.ReadonlyArray<string>;
}>;

export type ProjectSnapshot = {
  readonly projects: globalThis.ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly repositoryIdentity?:
      | {
          readonly canonicalKey: string;
          readonly locator: {
            readonly source: "git-remote";
            readonly remoteName: string;
            readonly remoteUrl: string;
          };
          readonly webUrl?: string;
          readonly rootPath?: string;
          readonly displayName?: string;
          readonly provider?: string;
          readonly owner?: string;
          readonly name?: string;
          readonly origin?: {
            readonly canonicalKey: string;
            readonly remoteUrl?: string;
            readonly displayName?: string;
          };
        }
      | null
      | undefined;
    readonly faviconPath?: string | null | undefined;
    readonly projectIcon?:
      | {
          readonly kind: "lucide";
          readonly name: string;
          readonly color: Wire1;
          readonly monogramText?: Wire2;
          readonly monogram?: Wire2;
        }
      | Wire3
      | Wire4
      | { readonly kind: string }
      | null
      | undefined;
    readonly defaultModelSelection: Wire5 | null;
    readonly defaultThreadEnvMode?: Wire8 | null | undefined;
    readonly autoPull?: Wire9;
    readonly scripts: globalThis.ReadonlyArray<Wire10>;
    readonly trackedFolders?:
      | globalThis.ReadonlyArray<{
          readonly path: string;
          readonly name: string;
          readonly discovered?: Wire9;
        }>
      | undefined;
    readonly pinnedAt?: string | null | undefined;
    readonly archivedAt?: string | null | undefined;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly deletedAt: string | null;
  }>;
  readonly updatedAt: string;
};

export type ThreadShellSnapshot = {
  readonly schemaVersion: number;
  readonly snapshotSequence: number;
  readonly threads: globalThis.ReadonlyArray<Wire12>;
  readonly archivedThreads: globalThis.ReadonlyArray<Wire12>;
};

export type ThreadSnapshot = {
  readonly schemaVersion: number;
  readonly snapshotSequence: number;
  readonly projection: {
    readonly thread: {
      readonly createdBy: Wire13;
      readonly creationSource: Wire14;
      readonly id: string;
      readonly projectId: string;
      readonly title: string;
      readonly providerInstanceId: string;
      readonly modelSelection: Wire5;
      readonly runtimeMode: Wire15;
      readonly interactionMode: Wire16;
      readonly branch: string | null;
      readonly worktreePath: string | null;
      readonly linkedPullRequest?: Wire17 | null | undefined;
      readonly pullRequests?: globalThis.ReadonlyArray<Wire18> | undefined;
      readonly branchPullRequest?: Wire17 | null | undefined;
      readonly issues?: globalThis.ReadonlyArray<Wire26> | undefined;
      readonly activeProviderThreadId: string | null;
      readonly historyOrigin?: Wire30;
      readonly linkOrigin?: Wire31;
      readonly delegatedFrom?: Wire33;
      readonly workflowRun?: Wire34;
      readonly handoff?: Wire35;
      readonly movedSubagentBranches?: globalThis.ReadonlyArray<string> | undefined;
      readonly lineage: Wire28;
      readonly forkedFrom: Wire29;
      readonly createdAt: string;
      readonly updatedAt: string;
      readonly archivedAt: string | null;
      readonly settledOverride?: "settled" | "active" | null | undefined;
      readonly settledAt?: string | null | undefined;
      readonly unsettledAt?: string | null | undefined;
      readonly snoozedUntil?: string | null | undefined;
      readonly snoozedAt?: string | null | undefined;
      readonly lastSnoozeWakeAt?: string | null | undefined;
      readonly limitRecovery?: Wire45 | null | undefined;
      readonly guestShare?:
        | {
            readonly id: string;
            readonly host: string;
            readonly createdAt: string;
            readonly expiresAt: string;
            readonly guestName: string | null;
            readonly messages: globalThis.ReadonlyArray<{
              readonly id: string;
              readonly text: string;
              readonly status: "pending" | "sent" | "dismissed";
              readonly submittedAt: string;
              readonly attachments?: globalThis.ReadonlyArray<Wire53> | undefined;
            }>;
          }
        | null
        | undefined;
      readonly pinnedAt?: string | null | undefined;
      readonly autoSettleDisabledAt?: string | null | undefined;
      readonly pinOrderKey?: string | null | undefined;
      readonly activeOrderKey?: string | null | undefined;
      readonly activeOrderAt?: string | null | undefined;
      readonly tags?: Wire46;
      readonly group?: Wire47 | null | undefined;
      readonly toolOverrides?: Wire48;
      readonly lastVisitedAt?: string | null | undefined;
      readonly opens?: Wire50;
      readonly titleRegeneration?:
        | { readonly requestId: string; readonly startedAt: string }
        | null
        | undefined;
      readonly lastTitleRegeneration?: Wire51 | null | undefined;
      readonly titleRenamed?: Wire9;
      readonly rollbackRequestId?: Wire11;
      readonly rollbackFailure?:
        | { readonly requestId: string; readonly message: string }
        | null
        | undefined;
      readonly rollbackUnrestored?:
        | { readonly requestId: string; readonly repositories: globalThis.ReadonlyArray<string> }
        | null
        | undefined;
      readonly deletedAt: string | null;
    };
    readonly runs: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly threadId: string;
      readonly ordinal: number;
      readonly providerInstanceId: string;
      readonly modelSelection: Wire5;
      readonly providerThreadId: string | null;
      readonly userMessageId: string;
      readonly rootNodeId: string | null;
      readonly activeAttemptId: string | null;
      readonly status: Wire36;
      readonly queuePosition?: number | null | undefined;
      readonly queueHeld?: Wire9;
      readonly explicitQueue?: true | undefined;
      readonly steerWhenReadyRunId?: Wire11;
      readonly requestedAt: string;
      readonly startedAt: string | null;
      readonly completedAt: string | null;
      readonly checkpointId: string | null;
      readonly contextHandoffId: string | null;
      readonly restartContinuationOfRunId?: Wire11;
      readonly manualContinuationOfRunId?: Wire11;
      readonly usageLimitContinuationOfRunId?: Wire11;
      readonly delegatedTaskId?: Wire11;
      readonly workStartedAt?: Wire57;
      readonly restartCancelledBackgroundWork?:
        | globalThis.ReadonlyArray<{
            readonly kind: "subagent" | "shell" | "monitor" | "task";
            readonly label: string;
            readonly id?: Wire11;
            readonly awaited?: true | undefined;
          }>
        | undefined;
      readonly sourcePlanRef?: { readonly threadId: string; readonly planId: string } | undefined;
      readonly delegatedCompletion?:
        | {
            readonly disposition: "open" | "stopped" | "disposed";
            readonly reopenedAfterStop?: true;
            readonly nextGeneration: number;
            readonly delivery: {
              readonly generation: number;
              readonly messageId: string;
              readonly taskIds: globalThis.ReadonlyArray<string>;
            } | null;
          }
        | undefined;
      readonly workspacePreparation?: Wire58;
      readonly freshContext?: Wire9;
      readonly outputSchema?: { readonly [x: string]: Json } | undefined;
      readonly output?: { readonly value: Json; readonly submittedAt: string } | undefined;
    }>;
    readonly attempts: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly nativeThreadId?: Wire25;
      readonly runId: string;
      readonly attemptOrdinal: number;
      readonly rootNodeId: string;
      readonly providerInstanceId: string;
      readonly providerThreadId: string;
      readonly providerTurnId: string | null;
      readonly reason: "initial" | "steering_restart" | "retry" | "provider_recovery";
      readonly status:
        | "pending"
        | "running"
        | "completed"
        | "interrupted"
        | "failed"
        | "cancelled"
        | "superseded";
      readonly startedAt: string | null;
      readonly completedAt: string | null;
      readonly startedModes?:
        | { readonly runtimeMode: Wire15; readonly interactionMode: Wire16 }
        | undefined;
    }>;
    readonly nodes: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly threadId: string;
      readonly runId: string | null;
      readonly parentNodeId: string | null;
      readonly rootNodeId: string;
      readonly kind:
        | "root_turn"
        | "assistant_message"
        | "reasoning"
        | "plan"
        | "todo_list"
        | "tool_call"
        | "approval_request"
        | "user_input_request"
        | "subagent"
        | "hook"
        | "system";
      readonly status:
        | "idle"
        | "pending"
        | "running"
        | "waiting"
        | "completed"
        | "interrupted"
        | "failed"
        | "cancelled"
        | "rolled_back";
      readonly countsForRun: boolean;
      readonly providerThreadId: string | null;
      readonly providerTurnId: string | null;
      readonly nativeItemRef: Wire60 | null;
      readonly runtimeRequestId: string | null;
      readonly checkpointScopeId: string | null;
      readonly startedAt: string | null;
      readonly completedAt: string | null;
    }>;
    readonly subagents: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly threadId: string;
      readonly runId: string | null;
      readonly parentNodeId: string;
      readonly origin: "provider_native" | "app_owned";
      readonly createdBy: Wire13;
      readonly driver: string;
      readonly providerInstanceId: string;
      readonly providerThreadId: string | null;
      readonly childThreadId: string | null;
      readonly remoteChild?: Wire62;
      readonly nativeTaskRef: Wire60 | null;
      readonly prompt: string;
      readonly title: string | null;
      readonly model: string | null;
      readonly modelSelection?: Wire63;
      readonly executedModel?: Wire25;
      readonly completionWake?: "always" | "settled_only" | undefined;
      readonly completionDelivery?:
        | {
            readonly state: "pending" | "claimed" | "acknowledged" | "delivered" | "disposed";
            readonly observedByRunId: string | null;
          }
        | undefined;
      readonly cancelledRunId?: Wire11;
      readonly status:
        | "idle"
        | "pending"
        | "running"
        | "waiting"
        | "completed"
        | "failed"
        | "cancelled"
        | "interrupted";
      readonly parked?: true | undefined;
      readonly progress?: Wire25;
      readonly workflow?:
        | {
            readonly name?: Wire11;
            readonly runHandles?:
              | {
                  readonly runId?: Wire11;
                  readonly transcriptDir?: Wire11;
                  readonly scriptPath?: Wire11;
                }
              | undefined;
            readonly phases: globalThis.ReadonlyArray<{
              readonly index: number;
              readonly title: string;
            }>;
            readonly agents: globalThis.ReadonlyArray<{
              readonly index: number;
              readonly label: string;
              readonly agentId?: Wire11;
              readonly childThreadId?: Wire11;
              readonly state: "queued" | "running" | "completed" | "failed";
              readonly stopped?: Wire9;
              readonly cached?: Wire9;
              readonly phaseIndex?: Wire22;
              readonly phaseTitle?: Wire11;
              readonly model?: Wire11;
              readonly effort?: Wire11;
              readonly speed?: Wire11;
              readonly attempt?: Wire22;
              readonly totalTokens?: Wire22;
              readonly toolCalls?: Wire22;
              readonly durationMs?: Wire22;
              readonly queuedAt?: Wire22;
              readonly startedAt?: Wire22;
              readonly completedAt?: Wire22;
              readonly prompt?: Wire64;
              readonly result?: Wire64;
            }>;
            readonly totalTokens?: Wire22;
            readonly toolCalls?: Wire22;
            readonly durationMs?: Wire22;
          }
        | undefined;
      readonly result: string | null;
      readonly startedAt: string | null;
      readonly completedAt: string | null;
      readonly updatedAt: string;
      readonly promptOmitted?: true;
      readonly resultOmitted?: true;
    }>;
    readonly providerSessions: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly driver: string;
      readonly providerInstanceId: string;
      readonly status: "starting" | "ready" | "running" | "waiting" | "stopped" | "error";
      readonly cwd: string;
      readonly model: string | null;
      readonly capabilities: {
        readonly sessions: {
          readonly supportsMultipleProviderThreadsPerSession: boolean;
          readonly supportsModelSwitchInSession: boolean;
          readonly supportsProviderSwitchingViaHandoff: boolean;
          readonly supportsRuntimeModeSwitchInSession: boolean;
          readonly pendingRequestsSurviveRestart: boolean;
        };
        readonly threads: {
          readonly canCreateEmptyThread: boolean;
          readonly canReadThreadSnapshot: boolean;
          readonly canRollbackThread: boolean;
          readonly canForkThread: boolean;
          readonly canForkFromTurn: boolean;
          readonly canForkWhileSourceRunning?: Wire9;
          readonly canForkFromSubagentThread: boolean;
          readonly exposesNativeThreadId: boolean;
        };
        readonly turns: {
          readonly supportsNativeGoals?: Wire9;
          readonly exposesNativeTurnId: boolean;
          readonly emitsTurnStarted: boolean;
          readonly emitsTurnCompleted: boolean;
          readonly supportsInterrupt: boolean;
          readonly supportsNativeResume?: Wire9;
          readonly supportsActiveSteering: boolean;
          readonly activeSteeringInterruptsTools?: Wire9;
          readonly activeSteeringAcceptsAttachments?: Wire9;
          readonly activeSteeringDuringCompaction?: Wire9;
          readonly supportsSteeringByInterruptRestart: boolean;
          readonly supportsQueuedMessages: boolean;
          readonly terminalStatusQuality: "strong" | "weak" | "none";
        };
        readonly streaming: {
          readonly streamsAssistantText: boolean;
          readonly streamsReasoning: boolean;
          readonly streamsToolOutput: boolean;
          readonly streamsPlanText: boolean;
          readonly emitsMessageCompleted: boolean;
        };
        readonly tools: {
          readonly exposesToolItemIds: boolean;
          readonly emitsToolStarted: boolean;
          readonly emitsToolCompleted: boolean;
          readonly emitsToolOutput: boolean;
          readonly supportsMcpTools: boolean;
          readonly supportsDynamicToolCallbacks: boolean;
          readonly supportsBackgroundWait?: Wire9;
        };
        readonly approvals: {
          readonly supportsCommandApproval: boolean;
          readonly supportsFileReadApproval: boolean;
          readonly supportsFileChangeApproval: boolean;
          readonly supportsApplyPatchApproval: boolean;
          readonly approvalsHaveNativeRequestIds: boolean;
          readonly approvalCallbacksAreLiveOnly: boolean;
          readonly approvalsCanOriginateFromSubagents: boolean;
        };
        readonly planning: {
          readonly emitsPlanUpdated: boolean;
          readonly emitsTodoList: boolean;
          readonly emitsProposedPlan: boolean;
          readonly supportsStructuredQuestions: boolean;
          readonly planDeltasHaveItemIds: boolean;
        };
        readonly subagents: {
          readonly supportsSubagents: boolean;
          readonly exposesSubagentThreadIds: boolean;
          readonly emitsSubagentLifecycle: boolean;
          readonly canWaitForSubagents: boolean;
          readonly canCloseSubagents: boolean;
          readonly canForkSubagentThread: boolean;
        };
        readonly context: {
          readonly acceptsSystemContext: boolean;
          readonly acceptsDeveloperContext: boolean;
          readonly acceptsSyntheticUserContext: boolean;
          readonly canGenerateSummaries: boolean;
          readonly canConsumeHandoffSummaries: boolean;
          readonly supportsDeltaHandoff: boolean;
          readonly supportsFullThreadHandoff: boolean;
          readonly maxRecommendedHandoffChars: number | null;
        };
        readonly checkpointing: {
          readonly appCanCheckpointFilesystem: boolean;
          readonly supportsNestedCheckpointScopes: boolean;
          readonly providerCanRollbackConversation: boolean;
          readonly providerRollbackReturnsSnapshot: boolean;
          readonly providerCanReadConversationSnapshot: boolean;
        };
        readonly identity: {
          readonly nativeThreadIds: Wire61;
          readonly nativeTurnIds: Wire61;
          readonly nativeItemIds: Wire61;
          readonly nativeRequestIds: Wire61;
        };
        readonly runtimePolicy?: { readonly enforcement: "native" | "client-boundary" } | undefined;
      };
      readonly extensionStatuses?:
        | globalThis.ReadonlyArray<{ readonly key: string; readonly text: string }>
        | undefined
        | undefined;
      readonly startupPhase?: string;
      readonly startupPhaseThreadId?: string;
      readonly createdAt: string;
      readonly updatedAt: string;
      readonly lastError: string | null;
    }>;
    readonly providerThreads: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly driver: string;
      readonly providerInstanceId: string;
      readonly providerSessionId: string | null;
      readonly appThreadId: string | null;
      readonly ownerNodeId: string | null;
      readonly nativeThreadRef: Wire60 | null;
      readonly nativeConversationHeadRef: Wire60 | null;
      readonly status: "not_loaded" | "idle" | "active" | "archived" | "closed" | "error";
      readonly firstRunOrdinal: number | null;
      readonly lastRunOrdinal: number | null;
      readonly handoffIds: globalThis.ReadonlyArray<string>;
      readonly forkedFrom: {
        readonly providerThreadId: string;
        readonly providerTurnId?: Wire11;
        readonly checkpointId?: Wire11;
      } | null;
      readonly pendingBackgroundTasks?: globalThis.ReadonlyArray<Wire41> | undefined | undefined;
      readonly contextUsage?:
        | {
            readonly usedTokens: number;
            readonly totalProcessedTokens?: Wire22;
            readonly maxTokens?: Wire65;
            readonly inputTokens?: Wire22;
            readonly cachedInputTokens?: Wire22;
            readonly outputTokens?: Wire22;
            readonly reasoningOutputTokens?: Wire22;
            readonly lastUsedTokens?: Wire22;
            readonly lastInputTokens?: Wire22;
            readonly lastCachedInputTokens?: Wire22;
            readonly lastOutputTokens?: Wire22;
            readonly lastReasoningOutputTokens?: Wire22;
            readonly toolUses?: Wire22;
            readonly durationMs?: Wire22;
            readonly compactsAutomatically?: Wire9;
            readonly autoCompactThreshold?: Wire65;
            readonly cost?: { readonly amount: number; readonly currency: string } | undefined;
          }
        | null
        | undefined
        | undefined;
      readonly nativeMetadata?: Wire66 | null | undefined | undefined;
      readonly goal?: Wire44 | null | undefined | undefined;
      readonly createdAt: string;
      readonly updatedAt: string;
    }>;
    readonly providerTurns: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly providerThreadId: string;
      readonly nodeId: string;
      readonly runAttemptId: string | null;
      readonly nativeTurnRef: Wire60 | null;
      readonly nativeThreadRef?: Wire67;
      readonly ordinal: number;
      readonly status: "pending" | "running" | "completed" | "interrupted" | "failed" | "cancelled";
      readonly startedAt: string | null;
      readonly completedAt: string | null;
      readonly tokenUsage?: Wire68;
      readonly turnTokenUsage?:
        | {
            readonly usageScope: "main_agent";
            readonly cachedInputTokens?: Wire22;
            readonly cacheCreationTokens?: Wire22;
            readonly reasoningTokens?: Wire22;
            readonly hasSubagents: boolean;
            readonly models?: Wire69;
            readonly localCommand?: Wire9;
            readonly otherUsage?: Wire70;
            readonly usageStatus: "complete";
            readonly inputTokens: number;
            readonly outputTokens: number;
          }
        | {
            readonly usageScope: "main_agent";
            readonly cachedInputTokens?: Wire22;
            readonly cacheCreationTokens?: Wire22;
            readonly reasoningTokens?: Wire22;
            readonly hasSubagents: boolean;
            readonly models?: Wire69;
            readonly localCommand?: Wire9;
            readonly otherUsage?: Wire70;
            readonly usageStatus: "partial" | "unavailable";
            readonly inputTokens?: Wire22;
            readonly outputTokens?: Wire22;
          }
        | undefined;
      readonly model?: Wire11;
      readonly promptDropped?: true | undefined;
    }>;
    readonly runtimeRequests: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly nodeId: string;
      readonly providerTurnId: string | null;
      readonly nativeRequestRef: Wire60 | null;
      readonly kind: Wire38;
      readonly status: "pending" | "resolved" | "expired" | "cancelled";
      readonly responseCapability:
        | {
            readonly type: "live";
            readonly providerSessionId: string;
            readonly supportsFeedback?: Wire9;
          }
        | { readonly type: "message" }
        | { readonly type: "not_resumable"; readonly reason: string };
      readonly createdAt: string;
      readonly resolvedAt: string | null;
      readonly decision?: Wire71;
      readonly feedback?: Wire25;
      readonly answers?: Wire73;
    }>;
    readonly messages: globalThis.ReadonlyArray<{
      readonly notification?: Wire75;
      readonly createdBy: Wire13;
      readonly creationSource: Wire14;
      readonly scheduledTaskId?: Wire11;
      readonly followsThreadSelection?: true | undefined;
      readonly senderThreadId?: Wire11;
      readonly linkedSender?: Wire79;
      readonly idleCompaction?: Wire80;
      readonly workflowScript?: Wire9;
      readonly id: string;
      readonly threadId: string;
      readonly runId: string | null;
      readonly nodeId: string | null;
      readonly role: Wire40;
      readonly text: string;
      readonly context?: Wire81;
      readonly attachments: globalThis.ReadonlyArray<Wire53>;
      readonly mediaSizes?: Wire82;
      readonly streaming: boolean;
      readonly createdAt: string;
      readonly updatedAt: string;
      readonly delegatedCompletion?:
        | {
            readonly parentRunId: string;
            readonly generation: number;
            readonly taskIds: globalThis.ReadonlyArray<string>;
          }
        | undefined;
    }>;
    readonly plans: globalThis.ReadonlyArray<
      | {
          readonly id: string;
          readonly threadId: string;
          readonly runId: Wire83;
          readonly nodeId: string;
          readonly status: Wire84;
          readonly detailInTurnItem?: Wire85;
          readonly kind: "proposed_plan";
          readonly markdown: string;
        }
      | {
          readonly id: string;
          readonly threadId: string;
          readonly runId: Wire83;
          readonly nodeId: string;
          readonly status: Wire84;
          readonly detailInTurnItem?: Wire85;
          readonly kind: "todo_list";
          readonly steps: globalThis.ReadonlyArray<Wire86>;
          readonly explanation?: Wire25;
          readonly reportedByRunId?: Wire11;
        }
    >;
    readonly turnItems: globalThis.ReadonlyArray<
      | Wire87
      | Wire102
      | Wire103
      | Wire104
      | Wire105
      | Wire106
      | Wire107
      | Wire109
      | Wire110
      | Wire111
      | Wire112
      | Wire113
      | Wire114
      | Wire117
      | Wire118
      | Wire119
      | Wire120
      | Wire122
      | Wire123
      | Wire124
      | Wire125
      | Wire126
      | Wire127
      | Wire128
      | Wire130
      | Wire131
      | Wire132
      | { readonly type: string }
    >;
    readonly checkpointScopes: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly threadId: string;
      readonly runId: string | null;
      readonly nodeId: string;
      readonly parentScopeId: string | null;
      readonly providerThreadId: string | null;
      readonly kind: "root_run" | "subagent" | "tool" | "provider_thread" | "manual";
      readonly ordinalWithinParent: number;
      readonly advancesAppRunCount: boolean;
      readonly cwd: string;
      readonly label?: string;
      readonly repositoryPath?: string;
      readonly createdAt: string;
    }>;
    readonly checkpoints: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly threadId: string;
      readonly scopeId: string;
      readonly runId: string | null;
      readonly nodeId: string;
      readonly parentCheckpointId: string | null;
      readonly ordinalWithinScope: number;
      readonly appRunOrdinal: number | null;
      readonly ref: string;
      readonly conversationOnly?: true | undefined;
      readonly status: "ready" | "missing" | "error" | "stale";
      readonly files: globalThis.ReadonlyArray<Wire115>;
      readonly filesTotal?: Wire116;
      readonly capturedAt: string;
    }>;
    readonly contextHandoffs: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly transferId?: string | null | undefined;
      readonly threadId: string;
      readonly targetRunId: string;
      readonly fromProviderThreadIds: globalThis.ReadonlyArray<string>;
      readonly toProviderThreadId: string;
      readonly coveredRunOrdinals: { readonly from: number; readonly to: number };
      readonly strategy:
        | "delta_since_target_last_seen"
        | "fork_delta_summary"
        | "full_thread_summary"
        | "checkpoint_summary"
        | "manual_context";
      readonly status: "pending" | "ready" | "failed" | "superseded";
      readonly summaryMessageId: string | null;
      readonly summaryText: string;
      readonly history?:
        | {
            readonly messages: globalThis.ReadonlyArray<{
              readonly role: "user" | "assistant";
              readonly text: string;
              readonly runStatus?: Wire25;
              readonly usageLimitResume?: Wire9;
              readonly compactionCommand?: Wire9;
              readonly threadId: string;
              readonly runId: string | null;
              readonly itemId: string;
              readonly providerThreadId: string | null;
              readonly status: string;
              readonly kind: string;
            }>;
            readonly coverage: string;
            readonly omittedItems: number;
            readonly omittedItemIds?: globalThis.ReadonlyArray<string> | undefined;
          }
        | undefined;
      readonly delivery?:
        | {
            readonly nativeThreadId: string;
            readonly status: "pending" | "injected" | "inline";
            readonly runId?: Wire11;
            readonly itemIds: globalThis.ReadonlyArray<string>;
            readonly omittedItemIds?: globalThis.ReadonlyArray<string> | undefined;
          }
        | undefined;
      readonly detailInTurnItem?: true | undefined;
      readonly createdByProviderInstanceId: string | null;
      readonly createdAt: string;
      readonly updatedAt: string;
    }>;
    readonly contextTransfers: globalThis.ReadonlyArray<{
      readonly id: string;
      readonly type:
        | "fork"
        | "provider_handoff"
        | "merge_back"
        | "subagent_spawn"
        | "subagent_result";
      readonly sourceThreadId: string;
      readonly targetThreadId: string;
      readonly sourcePoint: Wire133;
      readonly basePoint: Wire133 | null;
      readonly sourceProviderInstanceId: string | null;
      readonly sourceTokenUsage?: Wire68;
      readonly targetProviderInstanceId: string | null;
      readonly targetRunId: string | null;
      readonly status:
        | "pending"
        | "resolved_native"
        | "resolved_portable"
        | "failed"
        | "consumed"
        | "superseded";
      readonly resolution:
        | { readonly strategy: "native_fork"; readonly providerThreadRef: Wire60 }
        | { readonly strategy: "portable_context"; readonly contextHandoffId: string }
        | { readonly strategy: "delta_context"; readonly contextHandoffId: string }
        | { readonly strategy: "fork_delta_context"; readonly contextHandoffId: string }
        | { readonly strategy: "checkpoint_context"; readonly contextHandoffId: string }
        | null;
      readonly createdBy: Wire13;
      readonly error: string | null;
      readonly createdAt: string;
      readonly updatedAt: string;
      readonly consumedAt: string | null;
    }>;
    readonly visibleTurnItems: globalThis.ReadonlyArray<{
      readonly position: number;
      readonly visibility: "local" | "inherited" | "synthetic";
      readonly sourceThreadId: string;
      readonly sourceItemId: string;
      readonly item:
        | Wire87
        | Wire102
        | Wire103
        | Wire104
        | Wire105
        | Wire106
        | Wire107
        | Wire109
        | Wire110
        | Wire111
        | Wire112
        | Wire113
        | Wire114
        | Wire117
        | Wire118
        | Wire119
        | Wire120
        | Wire122
        | Wire123
        | Wire124
        | Wire125
        | Wire126
        | Wire127
        | Wire128
        | Wire130
        | Wire131
        | Wire132
        | { readonly type: string };
    }>;
    readonly updatedAt: string;
  };
};

export type OrchestrationCommand =
  | {
      readonly type: "thread.stop";
      readonly commandId: string;
      readonly threadId: string;
      readonly reason?: Wire25;
      readonly stopDelegatedTasks?: Wire9;
    }
  | {
      readonly type: "thread.create";
      readonly createdBy: Wire13;
      readonly creationSource: Wire14;
      readonly commandId: string;
      readonly threadId: string;
      readonly projectId: string;
      readonly title: string;
      readonly titleRenamed?: Wire9;
      readonly modelSelection: Wire5;
      readonly runtimeMode: Wire15;
      readonly interactionMode: Wire16;
      readonly branch: string | null;
      readonly worktreePath: string | null;
      readonly toolOverrides?: Wire48;
      readonly reviewPullRequest?:
        | {
            readonly host: string;
            readonly repository: string;
            readonly number: number;
            readonly url: string;
          }
        | undefined;
      readonly group?: Wire47 | undefined;
      readonly linkOrigin?: Wire31;
      readonly delegatedFrom?: Wire33;
      readonly workflowRun?: Wire34;
      readonly importedNativeThread?:
        | {
            readonly ref: {
              readonly driver: string;
              readonly nativeId: string;
              readonly strength: "strong";
            };
            readonly metadata?: Wire66 | undefined;
          }
        | undefined;
      readonly initialMessage?:
        | {
            readonly messageId: string;
            readonly text: string;
            readonly attachments: globalThis.ReadonlyArray<Wire53>;
            readonly context?: Wire81;
            readonly titleSeed?: Wire11;
            readonly scheduledTaskId?: Wire11;
            readonly senderThreadId?: Wire11;
            readonly linkedSender?: Wire79;
            readonly outputSchema?: { readonly [x: string]: Json } | undefined;
            readonly workspaceStrategy?: Wire58;
          }
        | undefined;
    }
  | { readonly type: "thread.archive"; readonly commandId: string; readonly threadId: string }
  | {
      readonly type: "thread.guest-share.close";
      readonly commandId: string;
      readonly threadId: string;
    }
  | {
      readonly type: "thread.guest-message.dismiss";
      readonly commandId: string;
      readonly threadId: string;
      readonly guestMessageId: string;
    }
  | { readonly type: "thread.unarchive"; readonly commandId: string; readonly threadId: string }
  | {
      readonly type: "thread.delete";
      readonly commandId: string;
      readonly threadId: string;
      readonly onlyIfUnused?: Wire9;
    }
  | {
      readonly type: "thread.settle";
      readonly commandId: string;
      readonly threadId: string;
      readonly expectedLatestRunId?: Wire11;
      readonly settledAt?: Wire57;
    }
  | {
      readonly type: "thread.auto-settle";
      readonly commandId: string;
      readonly threadId: string;
      readonly snapshotAt: string;
      readonly settledAt?: Wire57;
    }
  | {
      readonly type: "thread.unsettle";
      readonly commandId: string;
      readonly threadId: string;
      readonly reason: "user";
      readonly restoreUnsettledAt?: string | null | undefined;
    }
  | {
      readonly type: "thread.snooze";
      readonly commandId: string;
      readonly threadId: string;
      readonly snoozedUntil: string;
    }
  | {
      readonly type: "thread.unsnooze";
      readonly commandId: string;
      readonly threadId: string;
      readonly reason: "user";
    }
  | {
      readonly type: "thread.auto-settle.set";
      readonly commandId: string;
      readonly threadId: string;
      readonly enabled: boolean;
    }
  | {
      readonly type: "thread.pin";
      readonly commandId: string;
      readonly threadId: string;
      readonly orderKey?: Wire11;
    }
  | { readonly type: "thread.unpin"; readonly commandId: string; readonly threadId: string }
  | {
      readonly type: "thread.tag.set";
      readonly commandId: string;
      readonly threadId: string;
      readonly tag: string;
      readonly tagged: boolean;
    }
  | {
      readonly type: "thread.group.set";
      readonly commandId: string;
      readonly threadId: string;
      readonly group: Wire47 | null;
      readonly expectedGroup?: Wire47 | null | undefined;
    }
  | {
      readonly type: "thread.tool-overrides.set";
      readonly commandId: string;
      readonly threadId: string;
      readonly toolOverrides: Wire49;
    }
  | {
      readonly type: "thread.pin.reorder";
      readonly commandId: string;
      readonly threadId: string;
      readonly orderKey: string;
    }
  | {
      readonly type: "thread.active.reorder";
      readonly commandId: string;
      readonly threadId: string;
      readonly orderKey: string;
    }
  | {
      readonly type: "thread.visit";
      readonly commandId: string;
      readonly threadId: string;
      readonly visitedAt: string;
      readonly opened?: Wire9;
      readonly searchQuery?: string | undefined;
    }
  | { readonly type: "thread.mark-unread"; readonly commandId: string; readonly threadId: string }
  | {
      readonly type: "thread.metadata.update";
      readonly commandId: string;
      readonly threadId: string;
      readonly title?: Wire11;
      readonly regenerateTitle?: Wire9;
      readonly branch?: string | null | undefined;
      readonly worktreePath?: string | null | undefined;
      readonly expectedWorktreePath?: string | null | undefined;
      readonly expectedBranch?: string | null | undefined;
      readonly continuation?:
        | { readonly messageId: string; readonly text: string }
        | { readonly messageId: string; readonly resumeRunId: string }
        | undefined;
      readonly expectedEmpty?: Wire9;
      readonly limitRecovery?:
        | {
            readonly runId: string;
            readonly resetAt: string;
            readonly autoResume?: Wire9;
            readonly snooze?: Wire9;
          }
        | null
        | undefined;
      readonly linkedPullRequest?: Wire17 | null | undefined;
    }
  | {
      readonly type: "thread.pull-request.link";
      readonly commandId: string;
      readonly threadId: string;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
      readonly url: string;
      readonly source: Wire19;
      readonly repositoryWebUrl?: Wire11;
    }
  | {
      readonly type: "thread.pull-request.unlink";
      readonly commandId: string;
      readonly threadId: string;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }
  | {
      readonly type: "thread.pull-request-link.sync";
      readonly commandId: string;
      readonly threadId: string;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
      readonly url?: Wire11;
      readonly snapshot: Wire20;
      readonly stack: Wire23 | null;
    }
  | {
      readonly type: "thread.issue.link";
      readonly commandId: string;
      readonly threadId: string;
      readonly tracker: string;
      readonly host: string;
      readonly scope: string;
      readonly key: string;
      readonly projectId: string;
      readonly url: string;
      readonly displayKey: string;
      readonly title: string;
      readonly source: Wire27;
    }
  | {
      readonly type: "thread.issue.unlink";
      readonly commandId: string;
      readonly threadId: string;
      readonly tracker: string;
      readonly host: string;
      readonly scope: string;
      readonly key: string;
    }
  | {
      readonly type: "thread.pull-request.watch";
      readonly commandId: string;
      readonly threadId: string;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
      readonly watching: boolean;
      readonly until?: "checks" | "merged" | undefined;
      readonly checksPending?: Wire9;
      readonly expectedEndedWatch?: string | null | undefined;
      readonly link?:
        | { readonly url: string; readonly source: Wire19; readonly repositoryWebUrl?: Wire11 }
        | undefined;
    }
  | {
      readonly type: "thread.pull-request.sync";
      readonly commandId: string;
      readonly threadId: string;
      readonly projectId: string;
      readonly snapshotSequence: number;
      readonly expected: {
        readonly workspaceRoot: string;
        readonly branch: string | null;
        readonly worktreePath: string | null;
        readonly linkedPullRequest: Wire17 | null;
        readonly branchPullRequest: Wire17 | null;
      };
      readonly branchPullRequest: Wire17 | null;
      readonly linkedPullRequest?: Wire17 | undefined;
    }
  | {
      readonly type: "thread.title.regeneration.complete";
      readonly commandId: string;
      readonly threadId: string;
      readonly requestId: string;
      readonly title?: Wire11;
      readonly outcome?: { readonly status: Wire52; readonly message?: Wire25 } | undefined;
    }
  | {
      readonly type: "thread.runtime-mode.set";
      readonly commandId: string;
      readonly threadId: string;
      readonly runtimeMode: Wire15;
    }
  | {
      readonly type: "thread.interaction-mode.set";
      readonly commandId: string;
      readonly threadId: string;
      readonly interactionMode: Wire16;
    }
  | {
      readonly type: "thread.model-selection.set";
      readonly commandId: string;
      readonly threadId: string;
      readonly modelSelection: Wire5;
    }
  | {
      readonly type: "provider-session.detach";
      readonly commandId: string;
      readonly threadId: string;
      readonly providerSessionId: string;
      readonly reason?: Wire25;
    }
  | {
      readonly type: "message.dispatch";
      readonly notification?: Wire75;
      readonly guestMessageId?: Wire11;
      readonly createdBy: Wire13;
      readonly creationSource: Wire14;
      readonly scheduledTaskId?: Wire11;
      readonly senderThreadId?: Wire11;
      readonly linkedSender?: Wire79;
      readonly idleCompaction?: Wire80;
      readonly freshContext?: Wire9;
      readonly outputSchema?: { readonly [x: string]: Json } | undefined;
      readonly commandId: string;
      readonly threadId: string;
      readonly messageId: string;
      readonly text: string;
      readonly context?: Wire81;
      readonly attachments: globalThis.ReadonlyArray<Wire53>;
      readonly titleSeed?: Wire11;
      readonly modelSelection?: Wire63;
      readonly sourcePlanRef?: { readonly threadId: string; readonly planId: string } | undefined;
      readonly restartContinuationOfRunId?: Wire11;
      readonly usageLimitContinuationOfRunId?: Wire11;
      readonly manualContinuationOfRunId?: Wire11;
      readonly steerFollowUpOfRunId?: Wire11;
      readonly steerFollowUpAfterRunOrdinal?: Wire22;
      readonly usageLimitRecoveryRequestId?: Wire11;
      readonly deliveryIntent?: "auto" | "steer" | "restart" | undefined;
      readonly explicitQueue?: true | undefined;
      readonly delegatedCompletion?:
        | {
            readonly parentRunId: string;
            readonly generation: number;
            readonly taskIds: globalThis.ReadonlyArray<string>;
          }
        | undefined;
      readonly dispatchMode:
        | { readonly type: "defer_start"; readonly workspaceStrategy?: Wire58 }
        | { readonly type: "steer_active"; readonly targetRunId: string }
        | { readonly type: "restart_active"; readonly targetRunId: string }
        | { readonly type: "queue_after_active" }
        | { readonly type: "start_immediately" };
    }
  | {
      readonly type: "prepared-run.release";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
    }
  | {
      readonly type: "notification.delivery.accept";
      readonly commandId: string;
      readonly threadId: string;
      readonly messageId: string;
    }
  | {
      readonly type: "prepared-run.progress";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
      readonly phase: "worktree" | "setup";
    }
  | {
      readonly type: "prepared-run.fail";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
      readonly failure: Wire121;
    }
  | {
      readonly type: "prepared-run.retry";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
    }
  | {
      readonly type: "subagent.stop";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
      readonly subagentId: string;
    }
  | {
      readonly type: "run.interrupt";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
      readonly reason?: Wire25;
      readonly holdQueue?: Wire9;
    }
  | {
      readonly type: "queued-message.promote-to-steer";
      readonly commandId: string;
      readonly threadId: string;
      readonly queuedRunId: string;
      readonly targetRunId: string;
      readonly unattended?: Wire9;
    }
  | { readonly type: "queue.resume"; readonly commandId: string; readonly threadId: string }
  | {
      readonly type: "queued-run.start";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
    }
  | {
      readonly type: "queued-run.reorder";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
      readonly beforeRunId: string | null;
    }
  | {
      readonly type: "queued-run.cancel";
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
    }
  | {
      readonly type: "queued-run.edit";
      readonly modelSelection?: Wire63;
      readonly context?: Wire81;
      readonly commandId: string;
      readonly threadId: string;
      readonly runId: string;
      readonly text: string;
      readonly attachments?: globalThis.ReadonlyArray<Wire53> | undefined;
    }
  | {
      readonly type: "runtime-request.respond";
      readonly commandId: string;
      readonly threadId: string;
      readonly requestId: string;
      readonly decision?: Wire71;
      readonly feedback?: Wire25;
      readonly answers?: Wire73;
      readonly modelSelection?: Wire63;
      readonly attachmentsByQuestionId?: Wire108 | undefined;
      readonly createdBy?: Wire13 | undefined;
      readonly creationSource?: Wire14 | undefined;
    }
  | {
      readonly type: "thread.user-input.dismiss";
      readonly commandId: string;
      readonly threadId: string;
      readonly requestId: string;
    }
  | {
      readonly type: "checkpoint.rollback";
      readonly restoreFiles?: Wire9;
      readonly commandId: string;
      readonly threadId: string;
      readonly scopeId: string;
      readonly checkpointId: string;
    }
  | {
      readonly type: "thread.fork";
      readonly createdBy: Wire13;
      readonly creationSource: Wire14;
      readonly commandId: string;
      readonly sourceThreadId: string;
      readonly targetThreadId: string;
      readonly sourcePoint: Wire134;
      readonly title?: Wire11;
      readonly sideChat?: Wire9;
      readonly createdAt?: Wire57;
    }
  | {
      readonly type: "thread.merge_back";
      readonly createdBy: Wire13;
      readonly creationSource: Wire14;
      readonly commandId: string;
      readonly sourceThreadId: string;
      readonly targetThreadId: string;
      readonly sourcePoint: Wire134;
      readonly createdAt?: Wire57;
    }
  | {
      readonly type: "delegated_task.request";
      readonly createdBy: Wire13;
      readonly creationSource: Wire14;
      readonly commandId: string;
      readonly parentThreadId: string;
      readonly parentRunId: string;
      readonly parentNodeId: string;
      readonly task: string;
      readonly title?: Wire11;
      readonly modelSelection: Wire5;
      readonly runtimeMode: Wire15;
      readonly interactionMode: Wire16;
      readonly workspaceStrategy?: Wire58;
      readonly completionWake?: "always" | "settled_only" | undefined;
      readonly createdAt?: Wire57;
    }
  | {
      readonly type: "delegated_task.wake-policy";
      readonly commandId: string;
      readonly parentThreadId: string;
      readonly taskId: string;
      readonly completionWake: "always" | "settled_only";
    }
  | {
      readonly type: "delegated_task.completion-delivery.acknowledge";
      readonly commandId: string;
      readonly parentThreadId: string;
      readonly taskId: string;
      readonly observedByRunId: string | null;
    }
  | {
      readonly type: "delegated_task.completion-delivery.dispose";
      readonly commandId: string;
      readonly parentThreadId: string;
      readonly taskId: string;
    }
  | {
      readonly type: "thread.created.record";
      readonly commandId: string;
      readonly parentThreadId: string;
      readonly parentRunId: string;
      readonly parentNodeId: string;
      readonly targetThreadId: string;
      readonly targetRunId: string | null;
    }
  | {
      readonly type: "provider.switch";
      readonly commandId: string;
      readonly threadId: string;
      readonly modelSelection: Wire5;
    };

export type DispatchResult = { readonly sequence: number };

export type ServerSettings = {
  readonly favorites?: Wire135 | null | undefined;
  readonly providerModelPreferences?: Wire136 | null | undefined;
  readonly worktreeCleanup?: Wire137 | undefined;
  readonly storageCleanup?:
    | {
        readonly worktreeKeepWhen?: Wire138;
        readonly worktreeAfterDays?: Wire143;
        readonly worktreeSettledAfterDays?: Wire141;
        readonly worktreeOnMerge?: Wire9;
        readonly worktreeOnDelete?: Wire9;
        readonly worktreeUnchanged?: Wire9;
        readonly browserArtifactsAfterDays?: Wire143;
        readonly logsAfterDays?: Wire143;
      }
    | undefined;
  readonly worktreesDirectory?: Wire25;
  readonly fastWorktreeCheckout?: Wire9;
  readonly previousWorktreesDirectories?: globalThis.ReadonlyArray<string> | undefined;
  readonly responseStreamingMode?: Wire144 | undefined;
  readonly agentFeedback?: { readonly mode?: Wire145 } | undefined;
  readonly enableProviderUpdateChecks?: Wire9;
  readonly autoUpdateProviders?: Wire9;
  readonly continueThreadsAfterServerUpdate?: Wire9;
  readonly keepAwakeWhileAgentsWork?: Wire9;
  readonly requireConnectDeviceApproval?: Wire9;
  readonly enableAgentBrowserAccess?: Wire9;
  readonly enablePreviewTunnel?: Wire9;
  readonly cloudSpeechCredentials?:
    | {
        readonly openai?: Wire146;
        readonly xai?: Wire146;
        readonly openrouter?: Wire146;
        readonly elevenlabs?: Wire146;
      }
    | undefined;
  readonly speechModelId?: Wire25;
  readonly speechAcceleration?: Wire149 | undefined;
  readonly speechModelUnloadTimeout?: Wire150 | undefined;
  readonly speechProjectCustomWords?: Wire151 | undefined;
  readonly speechPostProcessingModelSelection?: Wire5 | null | undefined;
  readonly projectAgentBrowserAccessOverrides?: { readonly [x: string]: boolean } | undefined;
  readonly defaultAutoPull?: Wire9;
  readonly defaultProjectScripts?: globalThis.ReadonlyArray<Wire10> | undefined;
  readonly projectScriptOverrides?:
    | { readonly [x: string]: globalThis.ReadonlyArray<Wire10> | null }
    | undefined;
  readonly projectAutoPullOverrides?: { readonly [x: string]: boolean } | undefined;
  readonly defaultModelSelection?: Wire5 | null | undefined;
  readonly fallbackModelSelection?: Wire5 | null | undefined;
  readonly defaultRuntimeMode?: Wire15 | undefined;
  readonly projectSettingsOverrides?:
    | {
        readonly [x: string]: {
          readonly worktreeCleanup?: Wire137;
          readonly defaultModelSelection?: Wire152;
          readonly defaultRuntimeMode?: Wire15;
          readonly defaultThreadEnvMode?: Wire8;
          readonly newWorktreesStartFromOrigin?: boolean;
          readonly worktreeSubmodules?: unknown;
          readonly defaultAutoPull?: boolean;
          readonly defaultProjectScripts?: Wire153;
          readonly enableAgentBrowserAccess?: boolean;
          readonly enableAgentDeviceAccess?: boolean;
          readonly textGenerationModelSelection?: Wire5;
          readonly threadTitleInstructions?: string;
          readonly sourceControlWriterModelSelection?: Wire154;
          readonly reviewGuideModelSelection?: Wire155;
          readonly reviewGuideInstructions?: string;
          readonly sourceControlWritingStyle?: Wire156;
          readonly removeAgentCreditsOnMerge?: boolean;
          readonly branchNamingMode?: Wire159;
          readonly branchNamePrefix?: string;
          readonly branchNameInstructions?: string;
          readonly pullRequestMergeMethod?: Wire160;
          readonly sidebarAutoSettleOnMerge?: boolean;
          readonly sidebarAutoSettleAfterDays?: Wire162;
          readonly sidebarAutoSettleKeepPullRequests?: boolean;
          readonly continueThreadsAfterServerUpdate?: boolean;
          readonly responseStreamingMode?: Wire144;
          readonly speechProjectCustomWords?: Wire151;
          readonly providerInstances?: Wire163;
          readonly mcpServers?: unknown;
          readonly disabledSkills?: unknown;
        } & { readonly [x: string]: unknown };
      }
    | undefined;
  readonly projectSettingsFolded?: Wire9;
  readonly providerDisplayNamesMigrated?: Wire9;
  readonly enableAgentDeviceAccess?: Wire9;
  readonly enableDeviceSupport?: Wire9;
  readonly deviceOnboardingCompleted?: Wire9;
  readonly githubStarPromptDismissed?: Wire9;
  readonly deviceHosts?: Wire164 | undefined;
  readonly easDeviceHosts?: Wire165 | undefined;
  readonly simlockDeviceHosts?: Wire166 | undefined;
  readonly simlockDeviceHostsEnabled?: Wire9;
  readonly sidebarAutoSettleAfterDays?: number | null | undefined;
  readonly compactIdleThreads?: Wire167 | undefined;
  readonly idleCompaction?: Wire168;
  readonly snoozeLimitedThreads?: Wire9;
  readonly autoResumeLimitedThreads?: Wire9;
  readonly snoozePresets?: globalThis.ReadonlyArray<Wire169> | undefined;
  readonly hiddenThreadTags?: globalThis.ReadonlyArray<unknown> | undefined;
  readonly hideTaggedThreads?: Wire9;
  readonly guestSharingEnabled?: Wire9;
  readonly threadGroupsEnabled?: Wire9;
  readonly workflowsEnabled?: Wire9;
  readonly workflowSkippedRunsKept?: number | undefined;
  readonly promptSuggestionsEnabled?: Wire9;
  readonly backgroundCompactionEnabled?: Wire9;
  readonly mcpGatewayEnabled?: Wire9;
  readonly dismissedMcpSignIns?: globalThis.ReadonlyArray<string> | undefined;
  readonly disabledAgentMcpServers?: globalThis.ReadonlyArray<string> | undefined;
  readonly sidebarAutoSettleKeepPullRequests?: Wire9;
  readonly sidebarAutoSettleOnMerge?: Wire9;
  readonly backgroundActivity?:
    | {
        readonly schemaVersion?: 1 | undefined;
        readonly profile?: Wire170 | undefined;
        readonly baseProfile?: Wire171;
        readonly overrides?: Wire172 | undefined;
      }
    | undefined;
  readonly automaticGitFetchInterval?: Wire173;
  readonly providerHealthRefreshInterval?: Wire173;
  readonly backgroundActivityProfile?: Wire171 | undefined;
  readonly defaultTheme?: string | undefined;
  readonly defaultThemeSetAt?: string | undefined;
  readonly defaultAppearance?: Wire174 | undefined;
  readonly defaultAppearanceSetAt?: string | undefined;
  readonly defaultSidebarRowLayout?:
    | { readonly [x: string]: globalThis.ReadonlyArray<string> }
    | undefined;
  readonly defaultSidebarRowLayoutSetAt?: string | undefined;
  readonly environmentIcon?: Wire6;
  readonly environmentName?: Wire25;
  readonly defaultThreadEnvMode?: unknown;
  readonly newWorktreesStartFromOrigin?: Wire9;
  readonly worktreeSubmodules?: Wire6;
  readonly addProjectBaseDirectory?: Wire25;
  readonly ghqCloneLayout?: Wire9;
  readonly textGenerationModelSelection?: Wire5 | undefined;
  readonly threadTitleInstructions?: Wire25;
  readonly branchNamingMode?: Wire159 | undefined;
  readonly branchNamePrefix?: Wire25;
  readonly branchNameInstructions?: Wire25;
  readonly removeAgentCreditsOnMerge?: Wire9;
  readonly sourceControlWritingStyle?: Wire156 | undefined;
  readonly sourceControlWriterModelSelection?: Wire5 | null | undefined;
  readonly reviewGuidesEnabled?: Wire9;
  readonly reviewGuideModelSelection?: Wire5 | null | undefined;
  readonly reviewGuideInstructions?: Wire25;
  readonly pullRequestMergeMethod?: Wire161 | null | undefined;
  readonly providerInstances?: { readonly [x: string]: Wire175 } | undefined;
  readonly observability?:
    | {
        readonly otlpTracesUrl?: Wire25;
        readonly otlpMetricsUrl?: Wire25;
        readonly otlpLogsUrl?: Wire25;
      }
    | undefined;
  readonly sourceControlHosts?: { readonly [x: string]: Wire176 } | undefined;
  readonly offeredSourceControlProviders?: { readonly [x: string]: boolean } | undefined;
  readonly usageLimitSources?: { readonly [x: string]: Wire177 } | undefined;
  readonly textGenerators?: { readonly [x: string]: Wire178 } | undefined;
  readonly secretProviders?:
    | {
        readonly [x: string]: {
          readonly kind: string;
          readonly label: string;
          readonly config?: unknown;
        };
      }
    | undefined;
  readonly usageHistoryRetentionDays?: Wire179 | undefined;
  readonly usagePriceOverrides?: { readonly [x: string]: Wire180 } | undefined;
  readonly usageModelAliases?: { readonly [x: string]: string } | undefined;
  readonly usageModelFilter?: unknown;
  readonly mcpServers?: { readonly [x: string]: Wire181 } | undefined;
  readonly codexMcpToolApprovals?: globalThis.ReadonlyArray<Wire183> | undefined;
  readonly disabledSkills?: Wire184 | undefined;
};

export type ServerSettingsPatch = {
  readonly rememberCodexMcpToolApproval?: Wire183;
  readonly revokeCodexMcpToolApprovals?: globalThis.ReadonlyArray<Wire183>;
  readonly setModelFavorites?: globalThis.ReadonlyArray<{
    readonly provider: string;
    readonly model: string;
    readonly favorite: boolean;
  }>;
  readonly setModelsHidden?: globalThis.ReadonlyArray<{
    readonly provider: string;
    readonly model: string;
    readonly hidden: boolean;
  }>;
  readonly setProviderModelOrder?: {
    readonly provider: string;
    readonly modelOrder: globalThis.ReadonlyArray<string>;
  };
  readonly favorites?: Wire135;
  readonly providerModelPreferences?: Wire136;
  readonly migrateModelPreferences?: {
    readonly favorites?: Wire135;
    readonly providerModelPreferences?: Wire136;
  };
  readonly worktreeCleanup?:
    | { readonly mode: "off" }
    | {
        readonly mode: "custom";
        readonly rules: {
          readonly worktreeKeepWhen?: Wire139;
          readonly worktreeAfterDays?: Wire140;
          readonly worktreeSettledAfterDays?: Wire142;
          readonly worktreeOnMerge?: boolean;
          readonly worktreeOnDelete?: boolean;
          readonly worktreeUnchanged?: boolean;
        };
      }
    | null;
  readonly storageCleanup?: {
    readonly worktreeKeepWhen?: Wire139;
    readonly worktreeAfterDays?: Wire140;
    readonly worktreeSettledAfterDays?: Wire142;
    readonly worktreeOnMerge?: boolean;
    readonly worktreeOnDelete?: boolean;
    readonly worktreeUnchanged?: boolean;
    readonly browserArtifactsAfterDays?: Wire140;
    readonly logsAfterDays?: Wire140;
  };
  readonly worktreesDirectory?: string;
  readonly fastWorktreeCheckout?: boolean;
  readonly responseStreamingMode?: Wire144;
  readonly agentFeedback?: { readonly mode: Wire145 };
  readonly enableProviderUpdateChecks?: boolean;
  readonly autoUpdateProviders?: boolean;
  readonly continueThreadsAfterServerUpdate?: boolean;
  readonly keepAwakeWhileAgentsWork?: boolean;
  readonly requireConnectDeviceApproval?: boolean;
  readonly enableAgentBrowserAccess?: boolean;
  readonly enablePreviewTunnel?: boolean;
  readonly cloudSpeechCredentials?: {
    readonly openai?: Wire147;
    readonly xai?: Wire147;
    readonly openrouter?: Wire147;
    readonly elevenlabs?: Wire147;
  };
  readonly speechModelId?: string;
  readonly speechAcceleration?: Wire149;
  readonly speechModelUnloadTimeout?: Wire150;
  readonly speechProjectCustomWords?: Wire185;
  readonly speechPostProcessingModelSelection?: Wire5 | null;
  readonly projectAgentBrowserAccessOverrides?: { readonly [x: string]: boolean | null };
  readonly defaultAutoPull?: boolean;
  readonly defaultProjectScripts?: globalThis.ReadonlyArray<Wire10>;
  readonly projectScriptOverrides?: {
    readonly [x: string]: globalThis.ReadonlyArray<Wire10> | null;
  };
  readonly projectAutoPullOverrides?: { readonly [x: string]: boolean | null };
  readonly defaultModelSelection?: Wire5 | null;
  readonly defaultRuntimeMode?: Wire15;
  readonly fallbackModelSelection?: Wire5 | null;
  readonly projectSettingsOverrides?: {
    readonly [x: string]:
      | ({
          readonly worktreeCleanup?: Wire137;
          readonly defaultModelSelection?: Wire152;
          readonly defaultRuntimeMode?: Wire15;
          readonly defaultThreadEnvMode?: Wire8;
          readonly newWorktreesStartFromOrigin?: boolean;
          readonly worktreeSubmodules?: unknown;
          readonly defaultAutoPull?: boolean;
          readonly defaultProjectScripts?: Wire153;
          readonly enableAgentBrowserAccess?: boolean;
          readonly enableAgentDeviceAccess?: boolean;
          readonly textGenerationModelSelection?: Wire5;
          readonly threadTitleInstructions?: string;
          readonly sourceControlWriterModelSelection?: Wire154;
          readonly reviewGuideModelSelection?: Wire155;
          readonly reviewGuideInstructions?: string;
          readonly sourceControlWritingStyle?: Wire157;
          readonly removeAgentCreditsOnMerge?: boolean;
          readonly branchNamingMode?: Wire159;
          readonly branchNamePrefix?: string;
          readonly branchNameInstructions?: string;
          readonly pullRequestMergeMethod?: Wire160;
          readonly sidebarAutoSettleOnMerge?: boolean;
          readonly sidebarAutoSettleAfterDays?: Wire162;
          readonly sidebarAutoSettleKeepPullRequests?: boolean;
          readonly continueThreadsAfterServerUpdate?: boolean;
          readonly responseStreamingMode?: Wire144;
          readonly speechProjectCustomWords?: Wire185;
          readonly providerInstances?: Wire163;
          readonly mcpServers?: unknown;
          readonly disabledSkills?: unknown;
        } & { readonly [x: string]: unknown })
      | null;
  };
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly deviceOnboardingCompleted?: boolean;
  readonly githubStarPromptDismissed?: boolean;
  readonly deviceHosts?: Wire164;
  readonly easDeviceHosts?: Wire165;
  readonly simlockDeviceHosts?: Wire166;
  readonly simlockDeviceHostsEnabled?: boolean;
  readonly sidebarAutoSettleAfterDays?: number | null;
  readonly compactIdleThreads?: Wire167;
  readonly idleCompaction?: Wire168;
  readonly sidebarAutoSettleKeepPullRequests?: boolean;
  readonly sidebarAutoSettleOnMerge?: boolean;
  readonly autoResumeLimitedThreads?: boolean;
  readonly snoozeLimitedThreads?: boolean;
  readonly snoozePresets?: globalThis.ReadonlyArray<Wire169>;
  readonly hiddenThreadTags?: globalThis.ReadonlyArray<string>;
  readonly hideTaggedThreads?: boolean;
  readonly guestSharingEnabled?: boolean;
  readonly threadGroupsEnabled?: boolean;
  readonly workflowsEnabled?: boolean;
  readonly workflowSkippedRunsKept?: number;
  readonly promptSuggestionsEnabled?: boolean;
  readonly backgroundCompactionEnabled?: boolean;
  readonly mcpGatewayEnabled?: boolean;
  readonly dismissedMcpSignIns?: globalThis.ReadonlyArray<string>;
  readonly disabledAgentMcpServers?: globalThis.ReadonlyArray<string>;
  readonly setAgentMcpServerOff?: { readonly name: string; readonly off: boolean };
  readonly backgroundActivity?: {
    readonly schemaVersion?: 1;
    readonly profile?: Wire170;
    readonly baseProfile?: Wire171;
    readonly overrides?: Wire172;
  };
  readonly automaticGitFetchInterval?: number;
  readonly providerHealthRefreshInterval?: number;
  readonly backgroundActivityProfile?: Wire171;
  readonly defaultTheme?: string;
  readonly defaultThemeSetAt?: string;
  readonly defaultAppearance?: Wire174;
  readonly defaultAppearanceSetAt?: string;
  readonly defaultSidebarRowLayout?: { readonly [x: string]: globalThis.ReadonlyArray<string> };
  readonly defaultSidebarRowLayoutSetAt?: string;
  readonly environmentIcon?:
    | "server"
    | "cloud"
    | "linux"
    | "desktop"
    | "laptop"
    | "mac-mini"
    | "mac-studio"
    | null;
  readonly environmentName?: string;
  readonly defaultThreadEnvMode?: Wire8 | null;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly worktreeSubmodules?: "recursive" | "top-level" | "none" | null;
  readonly addProjectBaseDirectory?: string;
  readonly ghqCloneLayout?: boolean;
  readonly textGenerationModelSelection?: {
    readonly instanceId?: string;
    readonly model?: string;
    readonly options?: Wire7;
  };
  readonly threadTitleInstructions?: string;
  readonly branchNamingMode?: Wire159;
  readonly branchNamePrefix?: string;
  readonly branchNameInstructions?: string;
  readonly removeAgentCreditsOnMerge?: boolean;
  readonly sourceControlWritingStyle?: {
    readonly mode?: Wire158;
    readonly customInstructions?: string;
    readonly followChangeRequestTemplates?: boolean;
  };
  readonly sourceControlWriterModelSelection?: Wire5 | null;
  readonly reviewGuidesEnabled?: boolean;
  readonly reviewGuideModelSelection?: Wire5 | null;
  readonly reviewGuideInstructions?: string;
  readonly pullRequestMergeMethod?: Wire161 | null;
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
  readonly sourceControlHosts?: { readonly [x: string]: Wire176 };
  readonly offeredSourceControlProviders?: { readonly [x: string]: boolean };
  readonly providerInstances?: { readonly [x: string]: Wire175 };
  readonly usageLimitSources?: { readonly [x: string]: Wire177 | null };
  readonly textGenerators?: { readonly [x: string]: Wire178 | { readonly update: Wire178 } | null };
  readonly secretProviders?: {
    readonly [x: string]: {
      readonly kind: string;
      readonly label: string;
      readonly config?: unknown;
    } | null;
  };
  readonly usageHistoryRetentionDays?: Wire179;
  readonly usagePriceOverrides?: { readonly [x: string]: Wire180 | null };
  readonly usageModelAliases?: { readonly [x: string]: string | null };
  readonly mcpServers?: { readonly [x: string]: Wire181 | null };
  readonly removeProjectMcpServer?: { readonly projectId: string; readonly name: string };
  readonly disabledSkills?: Wire184;
};
