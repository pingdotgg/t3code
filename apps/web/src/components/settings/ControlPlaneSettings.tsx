import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AgentMemoryEntry,
  type AgentMemoryKind,
  type AgentProfile,
  type AttentionItem,
  AuthAccessWriteScope,
  type EnvironmentId,
  type McpApprovalRecord,
  type ProjectId,
  type ProviderGovernanceCapabilities,
  ThreadId,
  type TreeUsageSummary,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useNavigate } from "@tanstack/react-router";
import { mSource, T, useGT, Var } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  BellIcon,
  BookMarkedIcon,
  BotIcon,
  CheckIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { controlPlaneEnvironment } from "../../state/controlPlane";
import { useProjects } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  cacheHitRatioPercent,
  formatIsoShort,
  formatTokenCount,
  formatUsd,
  parseStretchContinuePayload,
} from "./ControlPlaneSettings.logic";
import { SettingsGroup } from "./SettingsGroup";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

type ControlPlaneTab = "attention" | "continuity" | "approvals" | "observatory" | "memory";

function failureDescription(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error ? (thrownErrorMessage(err, mSource) ?? err.message) : String(err);
}

function severityBadgeVariant(severity: AttentionItem["severity"]) {
  if (severity === "danger") return "error" as const;
  if (severity === "warn") return "warning" as const;
  return "info" as const;
}

function auditOutcomeBadgeVariant(outcome: string) {
  if (outcome === "denied" || outcome === "failed" || outcome === "refused_at_execution") {
    return "error" as const;
  }
  if (outcome === "ask_pending") return "warning" as const;
  if (outcome === "executed" || outcome === "allowed") return "success" as const;
  return "outline" as const;
}

function capabilityBadgeVariant(level: ProviderGovernanceCapabilities["nativeSandbox"]) {
  if (level === "supported") return "success" as const;
  if (level === "partial") return "warning" as const;
  return "outline" as const;
}

export function ControlPlaneSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();

  return (
    <SettingsPageContainer>
      {environment?.connection.phase === "connected" ? (
        <EnvironmentControlPlaneSettings
          key={environment.environmentId}
          environment={environment}
        />
      ) : (
        <SettingsSection title={gt`Agent Control Plane`}>
          <SettingsRow
            title={gt`No environment connected.`}
            description={gt`Connect an environment to inspect agent attention, MCP approvals, profiles, usage observatory, and provenance memory.`}
          />
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentControlPlaneSettings({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const environmentId: EnvironmentId = environment.environmentId;

  const [activeTab, setActiveTab] = useState<ControlPlaneTab>("attention");
  const [auditToolInput, setAuditToolInput] = useState("");
  const [auditThreadInput, setAuditThreadInput] = useState("");
  const [appliedAuditTool, setAppliedAuditTool] = useState("");
  const [appliedAuditThread, setAppliedAuditThread] = useState("");
  const [decisionNotes, setDecisionNotes] = useState<Readonly<Record<string, string>>>({});
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const [treeThreadInput, setTreeThreadInput] = useState("");
  const [treeUsage, setTreeUsage] = useState<TreeUsageSummary | null>(null);
  const totals = treeUsage?.totals;
  const hasUsageGaps = (totals?.unmeteredTurns ?? 0) + (totals?.partialTurns ?? 0) > 0;
  const noTokenData = hasUsageGaps && totals?.completeTurns === 0 && totals.totalTokens === 0;
  const [treeUsageLoading, setTreeUsageLoading] = useState(false);

  const [memoryQueryInput, setMemoryQueryInput] = useState("");
  const [appliedMemoryQuery, setAppliedMemoryQuery] = useState("");
  const [memoryProjectScope, setMemoryProjectScope] = useState<string>("__global__");
  const [includeRetracted, setIncludeRetracted] = useState(false);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteBody, setNoteBody] = useState("");
  const [noteKind, setNoteKind] = useState<AgentMemoryKind>("fact");
  const [savingNote, setSavingNote] = useState(false);
  const envProjects = useProjects().filter((project) => project.environmentId === environmentId);
  const selectedMemoryProject =
    memoryProjectScope === "__global__"
      ? undefined
      : envProjects.find((project) => project.id === memoryProjectScope);

  const markBusy = (id: string, active: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const attentionQueryInput = { limit: 50 };
  const approvalsQueryInput = { limit: 50 };
  const trimmedAuditTool = appliedAuditTool.trim();
  const trimmedAuditThread = appliedAuditThread.trim();
  const auditQueryInput = {
    limit: 50,
    ...(trimmedAuditTool.length > 0 ? { toolName: trimmedAuditTool } : {}),
    ...(trimmedAuditThread.length > 0 ? { threadId: ThreadId.make(trimmedAuditThread) } : {}),
  };
  const memorySearchPayload = {
    query: appliedMemoryQuery.trim(),
    includeRetracted,
    limit: 50,
    ...(selectedMemoryProject === undefined ? {} : { projectId: selectedMemoryProject.id }),
  };

  const attentionAtom = controlPlaneEnvironment.attentionList({
    environmentId,
    input: attentionQueryInput,
  });
  const approvalsAtom = controlPlaneEnvironment.mcpApprovalsList({
    environmentId,
    input: approvalsQueryInput,
  });
  const auditAtom = controlPlaneEnvironment.mcpAuditList({
    environmentId,
    input: auditQueryInput,
  });
  const profilesAtom = controlPlaneEnvironment.agentProfiles({
    environmentId,
    input: {},
  });
  const memoryAtom = controlPlaneEnvironment.memorySearch({
    environmentId,
    input: memorySearchPayload,
  });

  const attentionResult = useAtomValue(attentionAtom);
  const approvalsResult = useAtomValue(approvalsAtom);
  const auditResult = useAtomValue(auditAtom);
  const profilesResult = useAtomValue(profilesAtom);
  const memoryResult = useAtomValue(memoryAtom);

  const refreshAttention = useAtomRefresh(attentionAtom);
  const refreshApprovals = useAtomRefresh(approvalsAtom);
  const refreshAudit = useAtomRefresh(auditAtom);
  const refreshProfiles = useAtomRefresh(profilesAtom);
  const refreshMemory = useAtomRefresh(memoryAtom);

  const canContinueStretch = useAtomValue(
    controlPlaneEnvironment.stretchContinue.permissionAtom(environmentId),
  );
  const canDecideApproval = useAtomValue(
    controlPlaneEnvironment.mcpApprovalDecide.permissionAtom(environmentId),
  );
  const canInspectTreeUsage = useAtomValue(
    controlPlaneEnvironment.treeUsage.permissionAtom(environmentId),
  );
  const canWriteMemory = useAtomValue(
    controlPlaneEnvironment.memoryNote.permissionAtom(environmentId),
  );
  const canRetractMemory = useAtomValue(
    controlPlaneEnvironment.memoryRetract.permissionAtom(environmentId),
  );
  const canRestoreMemory = useAtomValue(
    controlPlaneEnvironment.memoryRestore.permissionAtom(environmentId),
  );

  const runContinueStretch = useAtomCommand(controlPlaneEnvironment.stretchContinue);
  const runDecideApproval = useAtomCommand(controlPlaneEnvironment.mcpApprovalDecide);
  const runTreeUsage = useAtomCommand(controlPlaneEnvironment.treeUsage);
  const runMemoryNote = useAtomCommand(controlPlaneEnvironment.memoryNote);
  const runMemoryRetract = useAtomCommand(controlPlaneEnvironment.memoryRetract);
  const runMemoryRestore = useAtomCommand(controlPlaneEnvironment.memoryRestore);

  const attentionItems = AsyncResult.isSuccess(attentionResult) ? attentionResult.value.items : [];
  const pendingApprovals = AsyncResult.isSuccess(approvalsResult)
    ? approvalsResult.value.approvals
    : [];
  const auditRecords = AsyncResult.isSuccess(auditResult) ? auditResult.value.records : [];
  const profiles: ReadonlyArray<AgentProfile> = AsyncResult.isSuccess(profilesResult)
    ? profilesResult.value.profiles
    : [];
  const providerGovernance = AsyncResult.isSuccess(profilesResult)
    ? profilesResult.value.providerGovernance
    : {};
  const memoryEntries: ReadonlyArray<AgentMemoryEntry> = AsyncResult.isSuccess(memoryResult)
    ? memoryResult.value.entries
    : [];

  const refreshAll = () => {
    refreshAttention();
    refreshApprovals();
    refreshAudit();
    refreshProfiles();
    refreshMemory();
  };

  const handleContinueStretch = async (item: AttentionItem) => {
    const payload = parseStretchContinuePayload(item);
    if (payload === null) return;
    markBusy(item.id, true);
    const result = await runContinueStretch({
      environmentId,
      input: {
        stretchId: payload.stretchId,
        pauseToken: payload.pauseToken,
      },
    });
    markBusy(item.id, false);
    if (result._tag === "Success") {
      refreshAttention();
      if (result.value.continued) {
        toastManager.add({
          type: "success",
          title: gt`Stretch continued`,
          description: result.value.newStretchId ?? payload.stretchId,
        });
      } else {
        toastManager.add({
          type: "warning",
          title: gt`Stretch already continued`,
          description: payload.stretchId,
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not continue stretch`,
        description: failureDescription(result),
      });
    }
  };

  const handleDecideApproval = async (
    approval: McpApprovalRecord,
    decision: "approve" | "deny",
  ) => {
    markBusy(approval.approvalId, true);
    const note = decisionNotes[approval.approvalId]?.trim();
    const result = await runDecideApproval({
      environmentId,
      input: {
        approvalId: approval.approvalId,
        decision,
        ...(note && note.length > 0 ? { note } : {}),
      },
    });
    markBusy(approval.approvalId, false);
    refreshApprovals();
    refreshAudit();
    refreshAttention();
    if (result._tag === "Success") {
      const status = result.value.status;
      toastManager.add({
        type: status === "refused_at_execution" ? "warning" : "success",
        title:
          status === "executed"
            ? gt`Approval executed`
            : status === "refused_at_execution"
              ? gt`Refused at execution by live policy`
              : decision === "approve"
                ? gt`Approval recorded`
                : gt`Approval denied`,
        description: `${approval.toolName} (${status})`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not submit approval decision`,
        description: failureDescription(result),
      });
    }
  };

  const handleLookupTreeUsage = async () => {
    const trimmed = treeThreadInput.trim();
    if (trimmed.length === 0) {
      toastManager.add({
        type: "error",
        title: gt`Enter a root thread ID`,
      });
      return;
    }
    setTreeUsageLoading(true);
    const result = await runTreeUsage({
      environmentId,
      input: { rootThreadId: ThreadId.make(trimmed) },
    });
    setTreeUsageLoading(false);
    if (result._tag === "Success") {
      setTreeUsage(result.value);
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not load thread tree usage`,
        description: failureDescription(result),
      });
    }
  };

  const handleAddMemoryNote = async () => {
    const title = noteTitle.trim();
    const body = noteBody.trim();
    if (title.length === 0 || body.length === 0) {
      toastManager.add({
        type: "error",
        title: gt`Title and body are required`,
      });
      return;
    }
    setSavingNote(true);
    const result = await runMemoryNote({
      environmentId,
      input: {
        title,
        body,
        kind: noteKind,
        trust: "owner",
        shared: true,
        ...(selectedMemoryProject === undefined
          ? {}
          : { projectId: selectedMemoryProject.id as ProjectId }),
      },
    });
    setSavingNote(false);
    if (result._tag === "Success") {
      setNoteTitle("");
      setNoteBody("");
      refreshMemory();
      toastManager.add({
        type: "success",
        title: gt`Memory note saved`,
        description: result.value.title,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save memory note`,
        description: failureDescription(result),
      });
    }
  };

  const handleRetractMemory = async (entry: AgentMemoryEntry) => {
    markBusy(entry.entryId, true);
    const result = await runMemoryRetract({
      environmentId,
      input: { entryId: entry.entryId },
    });
    markBusy(entry.entryId, false);
    if (result._tag === "Success") {
      refreshMemory();
      toastManager.add({
        type: "info",
        title: gt`Memory retracted`,
        description: entry.title,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not retract memory`,
        description: failureDescription(result),
      });
    }
  };

  const handleRestoreMemory = async (entry: AgentMemoryEntry) => {
    markBusy(entry.entryId, true);
    const result = await runMemoryRestore({
      environmentId,
      input: { entryId: entry.entryId },
    });
    markBusy(entry.entryId, false);
    if (result._tag === "Success") {
      refreshMemory();
      toastManager.add({
        type: "success",
        title: gt`Memory restored`,
        description: entry.title,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not restore memory`,
        description: failureDescription(result),
      });
    }
  };

  return (
    <div className="min-w-0 space-y-6">
      <SettingsSection
        title={gt`Agent Control Plane`}
        icon={<ShieldCheckIcon className="size-4 text-muted-foreground" />}
        headerAction={
          <Button size="sm" variant="outline" onClick={refreshAll}>
            <RefreshCwIcon />
            <T>Refresh</T>
          </Button>
        }
      >
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={attentionItems.length > 0 ? "warning" : "success"}>
              <BellIcon />
              <T>
                <Var>{attentionItems.length}</Var> attention items
              </T>
            </Badge>
            <Badge variant={pendingApprovals.length > 0 ? "warning" : "outline"}>
              <ShieldAlertIcon />
              <T>
                <Var>{pendingApprovals.length}</Var> pending approvals
              </T>
            </Badge>
            <Badge variant="outline">
              <BotIcon />
              <T>
                <Var>{profiles.length}</Var> agent profiles
              </T>
            </Badge>
            <Badge variant="outline">
              <BookMarkedIcon />
              <T>
                <Var>{memoryEntries.length}</Var> memory notes
              </T>
            </Badge>
          </div>

          {AsyncResult.isFailure(attentionResult) ||
          AsyncResult.isFailure(approvalsResult) ||
          AsyncResult.isFailure(profilesResult) ? (
            <Alert variant="warning">
              <AlertTriangleIcon />
              <AlertTitle>
                <T>Some control plane data could not be loaded</T>
              </AlertTitle>
              <AlertDescription>
                <T>
                  Check your access scopes on <Var>{environment.label}</Var> or refresh to retry.
                </T>
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      </SettingsSection>

      <div className="max-w-full overflow-x-auto pb-1">
        <ToggleGroup
          value={[activeTab]}
          onValueChange={(values) => {
            const next = values[0];
            if (
              next === "attention" ||
              next === "continuity" ||
              next === "approvals" ||
              next === "observatory" ||
              next === "memory"
            ) {
              setActiveTab(next);
            }
          }}
        >
          <Toggle value="attention">
            <T>
              Attention (<Var>{attentionItems.length}</Var>)
            </T>
          </Toggle>
          <Toggle value="continuity">
            <T>Continuity</T>
          </Toggle>
          <Toggle value="approvals">
            <T>
              Approvals & Audit (<Var>{pendingApprovals.length}</Var>)
            </T>
          </Toggle>
          <Toggle value="observatory">
            <T>
              Observatory & Profiles (<Var>{profiles.length}</Var>)
            </T>
          </Toggle>
          <Toggle value="memory">
            <T>
              Memory (<Var>{memoryEntries.length}</Var>)
            </T>
          </Toggle>
        </ToggleGroup>
      </div>

      {activeTab === "continuity" ? (
        <ControlPlaneContinuityTab environmentId={environmentId} />
      ) : null}

      {activeTab === "attention" ? (
        attentionItems.length === 0 ? (
          <SettingsGroup>
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <BellIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>Attention inbox is clear</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Paused stretches, pending MCP approvals, and auto-disabled routines surface
                    here.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </SettingsGroup>
        ) : (
          <SettingsGroup>
            {attentionItems.map((item) => {
              const stretchPayload = parseStretchContinuePayload(item);
              const isBusy = busyIds.has(item.id);
              return (
                <div
                  key={item.id}
                  className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={severityBadgeVariant(item.severity)} size="sm">
                        {item.severity}
                      </Badge>
                      <Badge variant="outline" size="sm">
                        {item.kind}
                      </Badge>
                      <span className="font-mono text-xs text-muted-foreground">
                        {formatIsoShort(item.createdAt)}
                      </span>
                    </div>
                    <p className="text-sm font-medium text-foreground">{item.title}</p>
                    <p className="text-xs text-muted-foreground">{item.detail}</p>
                    {item.threadId !== null ? (
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        <T>
                          Thread: <Var>{item.threadId}</Var>
                        </T>
                      </p>
                    ) : null}
                  </div>
                  {stretchPayload !== null ? (
                    <div className="shrink-0">
                      <Button
                        size="sm"
                        variant="default"
                        disabled={!canContinueStretch || isBusy}
                        onClick={() => void handleContinueStretch(item)}
                      >
                        <PlayIcon />
                        <T>Continue stretch</T>
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </SettingsGroup>
        )
      ) : null}

      {activeTab === "approvals" ? (
        <div className="space-y-6">
          <SettingsSection
            title={gt`Pending MCP Approvals`}
            icon={<ShieldAlertIcon className="size-4 text-muted-foreground" />}
          >
            {pendingApprovals.length === 0 ? (
              <Empty size="compact">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ShieldCheckIcon />
                  </EmptyMedia>
                  <EmptyTitle>
                    <T>No pending approvals</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      High-impact MCP tool calls gated by policy will pause here for review before
                      execution.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="divide-y divide-border/50">
                {pendingApprovals.map((approval) => {
                  const isBusy = busyIds.has(approval.approvalId);
                  return (
                    <div key={approval.approvalId} className="space-y-3 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-sm font-medium text-foreground">
                            {approval.toolName}
                          </span>
                          <Badge variant="warning" size="sm">
                            {approval.status}
                          </Badge>
                          <Badge variant="outline" size="sm">
                            {approval.initiator}
                          </Badge>
                        </div>
                        <span className="font-mono text-xs text-muted-foreground">
                          <T>
                            Expires <Var>{formatIsoShort(approval.expiresAt)}</Var>
                          </T>
                        </span>
                      </div>

                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1 rounded-lg border border-border/60 bg-background/60 p-3">
                          <p className="text-xs font-medium text-muted-foreground">
                            <T>Why requested</T>
                          </p>
                          <p className="text-xs text-foreground">{approval.why}</p>
                        </div>
                        <div className="space-y-1 rounded-lg border border-warning/40 bg-warning/5 p-3">
                          <p className="text-xs font-medium text-warning-foreground">
                            <T>Risk / Counter-argument</T>
                          </p>
                          <p className="text-xs text-foreground">{approval.counterArgument}</p>
                        </div>
                      </div>

                      <div className="space-y-1">
                        <p className="text-xs text-muted-foreground">
                          <T>Redacted arguments preview</T>
                        </p>
                        <pre className="overflow-x-auto rounded-md border border-border/50 bg-muted/40 p-2 font-mono text-xs text-foreground">
                          {approval.redactedArgsPreview}
                        </pre>
                      </div>

                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                        <div className="min-w-0 flex-1">
                          <Input
                            size="sm"
                            value={decisionNotes[approval.approvalId] ?? ""}
                            onChange={(event) => {
                              const nextValue = event.target.value;
                              setDecisionNotes((prev) => ({
                                ...prev,
                                [approval.approvalId]: nextValue,
                              }));
                            }}
                            placeholder={gt`Optional review note`}
                            aria-label={gt`Optional review note`}
                          />
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canDecideApproval || isBusy}
                            onClick={() => void handleDecideApproval(approval, "deny")}
                          >
                            <XIcon />
                            <T>Deny</T>
                          </Button>
                          <Button
                            size="sm"
                            variant="default"
                            disabled={!canDecideApproval || isBusy}
                            onClick={() => void handleDecideApproval(approval, "approve")}
                          >
                            <CheckIcon />
                            <T>Approve & Execute</T>
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </SettingsSection>

          <SettingsSection
            title={gt`MCP Audit Trail`}
            icon={<ActivityIcon className="size-4 text-muted-foreground" />}
          >
            <div className="space-y-4 p-4">
              <form
                className="flex flex-col gap-2 sm:flex-row"
                onSubmit={(event) => {
                  event.preventDefault();
                  setAppliedAuditTool(auditToolInput);
                  setAppliedAuditThread(auditThreadInput);
                }}
              >
                <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                  <Input
                    size="sm"
                    value={auditToolInput}
                    onChange={(event) => {
                      const next = event.target.value;
                      setAuditToolInput(next);
                      if (next.trim().length === 0) setAppliedAuditTool("");
                    }}
                    placeholder={gt`Filter by tool name (e.g. mn_worktree_delete)`}
                    aria-label={gt`Filter audit by tool name`}
                  />
                  <Input
                    size="sm"
                    value={auditThreadInput}
                    onChange={(event) => {
                      const next = event.target.value;
                      setAuditThreadInput(next);
                      if (next.trim().length === 0) setAppliedAuditThread("");
                    }}
                    placeholder={gt`Filter by thread ID`}
                    aria-label={gt`Filter audit by thread ID`}
                  />
                </div>
                <Button size="sm" variant="outline" type="submit">
                  <SearchIcon />
                  <T>Filter</T>
                </Button>
              </form>

              {auditRecords.length === 0 ? (
                <Empty size="compact">
                  <EmptyHeader>
                    <EmptyTitle>
                      <T>No matching audit entries</T>
                    </EmptyTitle>
                    <EmptyDescription>
                      <T>Governed MCP tool invocations are recorded here before execution.</T>
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="divide-y divide-border/50 rounded-lg border border-border/60">
                  {auditRecords.map((record) => (
                    <div
                      key={`${record.attemptId}:${record.occurredAt}:${record.outcome}`}
                      className="space-y-1 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-medium text-foreground">
                            {record.toolName}
                          </span>
                          <Badge variant={auditOutcomeBadgeVariant(record.outcome)} size="sm">
                            {record.outcome}
                          </Badge>
                          <Badge variant="outline" size="sm">
                            {record.initiator}
                          </Badge>
                        </div>
                        <span className="font-mono text-xs text-muted-foreground">
                          {formatIsoShort(record.occurredAt)}
                        </span>
                      </div>
                      {record.reason ? (
                        <p className="text-xs text-muted-foreground">{record.reason}</p>
                      ) : null}
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {record.redactedArgsPreview}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </SettingsSection>
        </div>
      ) : null}

      {activeTab === "observatory" ? (
        <div className="space-y-6">
          <SettingsSection
            title={gt`Thread Tree Usage Observatory`}
            icon={<ActivityIcon className="size-4 text-muted-foreground" />}
          >
            <div className="space-y-4 p-4">
              <div className="flex flex-col gap-2 sm:flex-row">
                <div className="min-w-0 flex-1">
                  <Input
                    size="sm"
                    font="mono"
                    value={treeThreadInput}
                    onChange={(event) => setTreeThreadInput(event.target.value)}
                    placeholder={gt`Root thread ID`}
                    aria-label={gt`Root thread ID`}
                  />
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canInspectTreeUsage || treeUsageLoading}
                  onClick={() => void handleLookupTreeUsage()}
                >
                  <SearchIcon />
                  <T>Inspect tree</T>
                </Button>
              </div>

              {treeUsage !== null ? (
                <div className="space-y-3">
                  {hasUsageGaps ? (
                    <p className="text-sm text-muted-foreground">
                      <T>Some turns have missing or incomplete usage data.</T>
                    </p>
                  ) : null}
                  <div className="grid gap-3 sm:grid-cols-4">
                    <div className="rounded-lg border border-border/60 bg-background/60 p-3">
                      <p className="text-xs text-muted-foreground">
                        <T>Uncached input</T>
                      </p>
                      <p className="font-mono text-base font-semibold text-foreground">
                        {noTokenData
                          ? gt`Unavailable`
                          : formatTokenCount(treeUsage.totals.uncachedInputTokens)}
                      </p>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-background/60 p-3">
                      <p className="text-xs text-muted-foreground">
                        <T>Cached input</T>
                      </p>
                      <p className="font-mono text-base font-semibold text-foreground">
                        {noTokenData ? (
                          gt`Unavailable`
                        ) : (
                          <>
                            {formatTokenCount(treeUsage.totals.cachedInputTokens)} (
                            {cacheHitRatioPercent(treeUsage.totals)}%)
                          </>
                        )}
                      </p>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-background/60 p-3">
                      <p className="text-xs text-muted-foreground">
                        <T>Output / Reasoning</T>
                      </p>
                      <p className="font-mono text-base font-semibold text-foreground">
                        {noTokenData ? (
                          gt`Unavailable`
                        ) : (
                          <>
                            {formatTokenCount(treeUsage.totals.outputTokens)} /{" "}
                            {formatTokenCount(treeUsage.totals.reasoningTokens)}
                          </>
                        )}
                      </p>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-background/60 p-3">
                      <p className="text-xs text-muted-foreground">
                        <T>Estimated USD</T>
                      </p>
                      <p className="font-mono text-base font-semibold text-foreground">
                        {hasUsageGaps && treeUsage.totals.estimatedCostUsd === 0
                          ? gt`Unavailable`
                          : formatUsd(treeUsage.totals.estimatedCostUsd)}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" size="sm">
                      <T>
                        <Var>{treeUsage.threadCount}</Var> threads (
                        <Var>{treeUsage.subagentCount}</Var> subagents)
                      </T>
                    </Badge>
                    {Object.entries(treeUsage.outcomes).map(([outcome, count]) => (
                      <Badge key={outcome} variant="secondary" size="sm">
                        {outcome}: {count}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </SettingsSection>

          <SettingsSection
            title={gt`Agent Profiles`}
            icon={<BotIcon className="size-4 text-muted-foreground" />}
          >
            <div className="divide-y divide-border/50">
              {profiles.map((profile) => (
                <div key={profile.id} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-foreground">
                        @{profile.handle}
                      </span>
                      <span className="text-sm text-muted-foreground">{profile.name}</span>
                      {profile.builtIn ? (
                        <Badge variant="secondary" size="sm">
                          <T>Built-in</T>
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {profile.sandboxProfile ? (
                        <Badge variant="outline" size="sm">
                          {profile.sandboxProfile}
                        </Badge>
                      ) : null}
                      {profile.maxRuntimeMode ? (
                        <Badge variant="outline" size="sm">
                          {profile.maxRuntimeMode}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  {profile.mcpToolGroups && profile.mcpToolGroups.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {profile.mcpToolGroups.map((group) => (
                        <Badge key={group} variant="info" size="sm">
                          {group}
                        </Badge>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </SettingsSection>

          <SettingsSection
            title={gt`Provider Governance Capabilities`}
            icon={<ShieldCheckIcon className="size-4 text-muted-foreground" />}
          >
            <div className="divide-y divide-border/50">
              {Object.entries(providerGovernance).map(([driver, caps]) => (
                <div key={driver} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-sm font-medium text-foreground">{driver}</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={capabilityBadgeVariant(caps.nativeSandbox)} size="sm">
                        <T>
                          Sandbox: <Var>{caps.nativeSandbox}</Var>
                        </T>
                      </Badge>
                      <Badge variant={capabilityBadgeVariant(caps.networkIsolation)} size="sm">
                        <T>
                          Network: <Var>{caps.networkIsolation}</Var>
                        </T>
                      </Badge>
                      <Badge variant={capabilityBadgeVariant(caps.nativeSubagentBounds)} size="sm">
                        <T>
                          Subagent bounds: <Var>{caps.nativeSubagentBounds}</Var>
                        </T>
                      </Badge>
                    </div>
                  </div>
                  {caps.notes ? (
                    <p className="text-xs text-muted-foreground">{caps.notes}</p>
                  ) : null}
                </div>
              ))}
            </div>
          </SettingsSection>
        </div>
      ) : null}

      {activeTab === "memory" ? (
        <div className="space-y-6">
          <SettingsSection
            title={gt`Add Owner Memory Note`}
            icon={<PlusIcon className="size-4 text-muted-foreground" />}
          >
            <div className="space-y-3 p-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <Input
                  size="sm"
                  value={noteTitle}
                  onChange={(event) => setNoteTitle(event.target.value)}
                  placeholder={gt`Short title (e.g. Deploy target rules)`}
                  aria-label={gt`Memory note title`}
                />
                <div className="max-w-full overflow-x-auto">
                  <ToggleGroup
                    value={[noteKind]}
                    onValueChange={(values) => {
                      const next = values[0];
                      if (
                        next === "fact" ||
                        next === "decision" ||
                        next === "preference" ||
                        next === "lesson"
                      ) {
                        setNoteKind(next);
                      }
                    }}
                  >
                    <Toggle value="fact">
                      <T>Fact</T>
                    </Toggle>
                    <Toggle value="decision">
                      <T>Decision</T>
                    </Toggle>
                    <Toggle value="preference">
                      <T>Preference</T>
                    </Toggle>
                    <Toggle value="lesson">
                      <T>Lesson</T>
                    </Toggle>
                  </ToggleGroup>
                </div>
              </div>

              <Textarea
                rows={3}
                value={noteBody}
                onChange={(event) => setNoteBody(event.target.value)}
                placeholder={gt`Write durable project context. Secrets and tokens are rejected automatically.`}
                aria-label={gt`Memory note body`}
              />

              <div className="flex flex-wrap items-center justify-between gap-3">
                {envProjects.length > 0 ? (
                  <div className="w-56">
                    <Select
                      value={selectedMemoryProject?.id ?? "__global__"}
                      onValueChange={(value) => {
                        if (value !== null) setMemoryProjectScope(value);
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Memory project scope`}>
                        <SelectValue>
                          {selectedMemoryProject?.title ?? <T>All projects (global)</T>}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="__global__">
                          <T>All projects (global)</T>
                        </SelectItem>
                        {envProjects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.title}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : (
                  <div />
                )}
                <Button
                  size="sm"
                  variant="default"
                  disabled={!canWriteMemory || savingNote}
                  onClick={() => void handleAddMemoryNote()}
                >
                  <PlusIcon />
                  <T>Save owner note</T>
                </Button>
              </div>
            </div>
          </SettingsSection>

          <SettingsSection
            title={gt`Provenance Memory Store`}
            icon={<BookMarkedIcon className="size-4 text-muted-foreground" />}
          >
            <div className="space-y-4 p-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <form
                  className="flex min-w-0 flex-1 items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    setAppliedMemoryQuery(memoryQueryInput);
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <Input
                      size="sm"
                      value={memoryQueryInput}
                      onChange={(event) => {
                        const next = event.target.value;
                        setMemoryQueryInput(next);
                        if (next.trim().length === 0) setAppliedMemoryQuery("");
                      }}
                      placeholder={gt`Search memory notes`}
                      aria-label={gt`Search memory notes`}
                    />
                  </div>
                  <Button size="sm" variant="outline" type="submit">
                    <SearchIcon />
                    <T>Search</T>
                  </Button>
                </form>
                <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                  <Switch
                    size="sm"
                    checked={includeRetracted}
                    onCheckedChange={(checked) => setIncludeRetracted(checked)}
                  />
                  <T>Show retracted</T>
                </label>
              </div>

              {memoryEntries.length === 0 ? (
                <Empty size="compact">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <BookMarkedIcon />
                    </EmptyMedia>
                    <EmptyTitle>
                      <T>No memory entries found</T>
                    </EmptyTitle>
                    <EmptyDescription>
                      <T>Add an owner note above or toggle retracted entries to inspect history.</T>
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="divide-y divide-border/50 rounded-lg border border-border/60">
                  {memoryEntries.map((entry) => {
                    const isRetracted = entry.retractedAt !== null;
                    const isBusy = busyIds.has(entry.entryId);
                    return (
                      <div
                        key={entry.entryId}
                        className="flex flex-col gap-3 p-3 sm:flex-row sm:items-start sm:justify-between"
                      >
                        <div className="min-w-0 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge
                              variant={entry.trust === "owner" ? "success" : "secondary"}
                              size="sm"
                            >
                              {entry.trust}
                            </Badge>
                            <Badge variant="outline" size="sm">
                              {entry.kind}
                            </Badge>
                            {isRetracted ? (
                              <Badge variant="warning" size="sm">
                                <T>Retracted</T>
                              </Badge>
                            ) : null}
                            <span className="font-mono text-xs text-muted-foreground">
                              {formatIsoShort(entry.createdAt)}
                            </span>
                          </div>
                          <p className="text-sm font-medium text-foreground">{entry.title}</p>
                          <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                            {entry.body}
                          </p>
                        </div>

                        <div className="shrink-0">
                          {isRetracted ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!canRestoreMemory || isBusy}
                              onClick={() => void handleRestoreMemory(entry)}
                            >
                              <RotateCcwIcon />
                              <T>Restore</T>
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!canRetractMemory || isBusy}
                              onClick={() => void handleRetractMemory(entry)}
                            >
                              <Trash2Icon />
                              <T>Retract</T>
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </SettingsSection>
        </div>
      ) : null}
    </div>
  );
}

function ControlPlaneContinuityTab({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const continuityAtom = controlPlaneEnvironment.continuitySnapshot({
    environmentId,
    input: { includeClosed: true },
  });
  const continuityResult = useAtomValue(continuityAtom);
  const refreshContinuity = useAtomRefresh(continuityAtom);
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings);
  const continuitySnapshot = AsyncResult.isSuccess(continuityResult)
    ? continuityResult.value
    : null;
  const continuityCounts = {
    canResume:
      continuitySnapshot?.items.filter((item) => item.destination === "can_resume").length ?? 0,
    needsYou:
      continuitySnapshot?.items.filter((item) => item.destination === "needs_you").length ?? 0,
    waiting: continuitySnapshot?.items.filter((item) => item.destination === "waiting").length ?? 0,
    running: continuitySnapshot?.items.filter((item) => item.destination === "running").length ?? 0,
  };

  const handleToggleContinuityPause = async (paused: boolean) => {
    const result = await updateServerSettings({
      environmentId,
      input: {
        patch: {
          threadContinuity: { paused },
        },
      },
    });
    if (result._tag === "Success") {
      refreshContinuity();
      toastManager.add({
        type: "success",
        title: paused ? gt`Automatic continuity paused` : gt`Automatic continuity resumed`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update continuity settings`,
        description: failureDescription(result),
      });
    }
  };

  return (
    <SettingsSection
      title={gt`Thread continuity`}
      icon={<ActivityIcon className="size-4 text-muted-foreground" />}
      headerAction={
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/continuity",
              search: { env: environmentId },
            })
          }
        >
          <T>Open board</T>
        </Button>
      }
    >
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant={
              continuitySnapshot?.config.mode === "pilot" && !continuitySnapshot.config.paused
                ? "warning"
                : "outline"
            }
          >
            {continuitySnapshot?.config.mode === "pilot" ? (
              continuitySnapshot.config.paused ? (
                <T>Pilot paused</T>
              ) : (
                <T>Pilot active</T>
              )
            ) : (
              <T>Shadow mode</T>
            )}
          </Badge>
          <Badge variant="success" size="sm">
            <T>
              <Var>{continuityCounts.canResume}</Var> can resume
            </T>
          </Badge>
          <Badge variant="warning" size="sm">
            <T>
              <Var>{continuityCounts.needsYou}</Var> need you
            </T>
          </Badge>
          <Badge variant="outline" size="sm">
            <T>
              <Var>{continuityCounts.waiting}</Var> waiting
            </T>
          </Badge>
          <Badge variant="info" size="sm">
            <T>
              <Var>{continuityCounts.running}</Var> running
            </T>
          </Badge>
        </div>
        <SettingsRow
          title={gt`Pause automatic continuity`}
          description={gt`Halts new pilot admissions immediately without changing existing worktrees or history.`}
          control={
            <Switch
              checked={continuitySnapshot?.config.paused ?? false}
              disabled={!canWriteAccess || continuitySnapshot === null}
              onCheckedChange={(checked) => void handleToggleContinuityPause(Boolean(checked))}
              aria-label={gt`Pause automatic continuity`}
            />
          }
        />
      </div>
    </SettingsSection>
  );
}
