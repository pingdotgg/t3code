import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  CommandId,
  isMeituanServiceEnabled,
  type EnvironmentId,
  type WorkItem,
  type WorkItemCommandInput,
  type DeliverySummary,
  type IssueOption,
  type ScopedThreadRef,
  type WorkItemId,
} from "@t3tools/contracts";
import {
  canManageMeituanRelease,
  DELIVERY_PROGRESS_LABELS,
  pullRequestLabel,
  workItemExecutionIsActive,
} from "@t3tools/client-runtime/work-item";
import { useState } from "react";
import { randomUUID } from "~/lib/utils";
import { useOpenChangeRequestLink } from "~/lib/openPullRequestLink";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { IssueSelect } from "./IssueSelect";
import { RefreshCwIcon, UnlinkIcon, MessageSquareIcon } from "lucide-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { DeliveryStages } from "./DeliveryStages";

export function RequirementDeliveryPanel({
  environmentId,
  item,
  summary,
  transitions = [],
  panelRef,
}: {
  environmentId: EnvironmentId;
  item: WorkItem;
  summary?: DeliverySummary | undefined;
  transitions?: readonly IssueOption[];
  panelRef?: ScopedThreadRef | undefined;
}) {
  const t = useUiTranslation();
  const navigate = useNavigate();
  const openChangeRequest = useOpenChangeRequestLink(undefined, panelRef);
  const canRefresh = useAtomValue(
    serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
  );
  const canCreateMcm = useAtomValue(
    serverEnvironment.createWorkItemMcmPlan.permissionAtom(environmentId),
  );
  const canSkipRelease = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "skip_release" }),
  );
  const mutate = useAtomCommand(serverEnvironment.mutateWorkItem);
  const refresh = useAtomCommand(serverEnvironment.refreshWorkItemDelivery);
  const createMcmPlan = useAtomCommand(serverEnvironment.createWorkItemMcmPlan);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [reopenDraft, setReopenDraft] = useState<{ itemId: WorkItemId; value: string } | null>(
    null,
  );
  const [completionDraft, setCompletionDraft] = useState<{
    itemId: WorkItemId;
    value: string;
  } | null>(null);
  const delivery = item.delivery;
  const meituanEnabled = useEnvironmentSettings(environmentId, (settings) =>
    isMeituanServiceEnabled(settings, "requirements"),
  );
  const enabled = delivery?.issue.provider !== "meituan" || meituanEnabled;
  const needsCompletionState =
    delivery !== undefined &&
    delivery.issue.provider === "meituan" &&
    Boolean(delivery.syncError && /completed state/iu.test(delivery.syncError));
  const fallbackIssueDetail = useEnvironmentQuery(
    delivery !== undefined &&
      transitions.length === 0 &&
      enabled &&
      delivery.issue.provider === "meituan" &&
      (needsCompletionState || Boolean(delivery.evidence.anomaly))
      ? sourceControlEnvironment.issueDetail({
          environmentId,
          input: {
            projectId: item.projectId,
            provider: delivery.issue.provider,
            scope: delivery.issue.repository,
            id: delivery.issue.id,
          },
        })
      : null,
  );
  if (!delivery) return null;
  const reopenState = reopenDraft?.itemId === item.id ? reopenDraft.value : "";
  const completionState = completionDraft?.itemId === item.id ? completionDraft.value : "";
  const effectiveTransitions =
    transitions.length > 0 ? transitions : (fallbackIssueDetail.data?.transitions ?? []);
  const releaseSkipped = delivery.releaseSkippedRevision === delivery.scope.revision;
  const activeMcmExecution = item.executions.findLast(
    (execution) =>
      execution.deliveryRevision === delivery.scope.revision &&
      workItemExecutionIsActive(execution),
  );
  const activeMcmThreadId = activeMcmExecution?.threadId ?? summary?.activeMcmThreadId;
  const canManageRelease =
    enabled &&
    !item.archived &&
    item.status !== "done" &&
    !releaseSkipped &&
    delivery.evidence.anomaly === null &&
    canManageMeituanRelease(delivery.issue.provider, summary);
  const mergedPullRequests = delivery.scope.requiredPullRequests.filter((url) =>
    delivery.evidence.pullRequests.some((pr) => pr.url === url && pr.merged),
  ).length;
  const run = async (action: string, input: WorkItemCommandInput) => {
    setBusyAction(action);
    await mutate({ environmentId, input });
    setBusyAction(null);
  };
  const handleCreateMcm = async () => {
    if (!canCreateMcm || busyAction !== null || !enabled) return;
    setBusyAction("create_mcm");
    const result = await createMcmPlan({ environmentId, input: { id: item.id } });
    setBusyAction(null);
    if (result._tag === "Success" && result.value.reused) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: result.value.threadId },
      });
    }
  };
  const handleSkipRelease = async () => {
    if (!canSkipRelease || !canRefresh || busyAction !== null || !enabled) return;
    setBusyAction("skip_release");
    const result = await mutate({
      environmentId,
      input: {
        type: "skip_release",
        commandId: CommandId.make(randomUUID()),
        id: item.id,
        expectedVersion: item.version,
        scopeRevision: delivery.scope.revision,
      },
    });
    if (result._tag === "Success") {
      await refresh({ environmentId, input: { id: item.id } });
    }
    setBusyAction(null);
  };
  const handleConfirmScope = async () => {
    if (!canRefresh || busyAction !== null || item.archived) return;
    setBusyAction("confirm_scope");
    const result = await mutate({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(randomUUID()),
        id: item.id,
        expectedVersion: item.version,
        scopeRevision: delivery.scope.revision,
      },
    });
    if (result._tag === "Success" && enabled) {
      await refresh({ environmentId, input: { id: item.id } });
    }
    setBusyAction(null);
  };
  const handleCompletionState = async () => {
    if (busyAction !== null || !completionState || item.archived) return;
    setBusyAction("completion_state");
    const result = await mutate({
      environmentId,
      input: {
        type: "completion_state",
        commandId: CommandId.make(randomUUID()),
        id: item.id,
        expectedVersion: item.version,
        state: completionState,
      },
    });
    if (result._tag === "Success") {
      setCompletionDraft(null);
      await refresh({ environmentId, input: { id: item.id } });
    }
    setBusyAction(null);
  };
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium">{t("Delivery progress")}</h3>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t("Refresh delivery")}
                disabled={!canRefresh || busyAction !== null || !enabled}
                onClick={async () => {
                  setBusyAction("refresh");
                  await refresh({ environmentId, input: { id: item.id } });
                  setBusyAction(null);
                }}
              />
            }
          >
            {busyAction === "refresh" ? <Spinner size="xs" /> : <RefreshCwIcon />}
          </TooltipTrigger>
          <TooltipPopup>{t("Refresh delivery")}</TooltipPopup>
        </Tooltip>
      </div>
      <DeliveryStages provider={delivery.issue.provider} summary={summary} />
      <div>
        <p className="text-xs text-muted-foreground">
          {summary
            ? t(
                summary.synced && summary.progress === "delivery_complete"
                  ? "Completed"
                  : DELIVERY_PROGRESS_LABELS[summary.progress],
              )
            : t("Needs confirmation")}
        </p>
      </div>
      {delivery.syncError ? (
        <p role="alert" className="text-xs text-destructive">
          {t(delivery.syncError)}
        </p>
      ) : null}
      {delivery.evidence.anomaly ? (
        <p role="alert" className="text-xs text-destructive">
          {t(delivery.evidence.anomaly)}
        </p>
      ) : null}
      {enabled && !item.archived && delivery.evidence.anomaly && effectiveTransitions.length > 0 ? (
        <div className="space-y-2">
          <IssueSelect
            label={t("Reopen issue")}
            value={reopenState}
            options={[{ value: "", label: t("Choose reopened state") }, ...effectiveTransitions]}
            onChange={(value) => setReopenDraft({ itemId: item.id, value })}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!canRefresh || busyAction !== null || !reopenState || item.archived}
            onClick={async () => {
              setBusyAction("reopen_delivery");
              const result = await mutate({
                environmentId,
                input: {
                  type: "reopen_delivery",
                  commandId: CommandId.make(randomUUID()),
                  id: item.id,
                  expectedVersion: item.version,
                  state: reopenState,
                },
              });
              if (result._tag === "Success") {
                setReopenDraft(null);
                await refresh({ environmentId, input: { id: item.id } });
              }
              setBusyAction(null);
            }}
          >
            {busyAction === "reopen_delivery" ? <Spinner size="xs" /> : null}
            {t("Confirm reopen")}
          </Button>
        </div>
      ) : null}
      {item.sources.length > 0 ? (
        <details className="border-t border-border/60 pt-3">
          <summary className="cursor-pointer text-xs font-medium">
            {t("Linked conversations")}{" "}
            <span className="text-muted-foreground">{item.sources.length}</span>
          </summary>
          <div className="mt-2 space-y-1">
            {item.sources.map((source) => (
              <div key={source.threadId} className="flex min-w-0 items-center gap-2">
                <Link
                  className="flex min-w-0 flex-1 items-center gap-2 py-2 text-xs hover:underline"
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId: source.threadId }}
                >
                  <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{source.title}</span>
                </Link>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("Unlink")}
                  title={t("Unlink")}
                  disabled={!canRefresh || busyAction !== null}
                  onClick={() =>
                    void run(`unlink:${source.threadId}`, {
                      type: "unlink_issue_thread",
                      id: item.id,
                      expectedVersion: item.version,
                      commandId: CommandId.make(randomUUID()),
                      threadId: source.threadId,
                    })
                  }
                >
                  {busyAction === `unlink:${source.threadId}` ? (
                    <Spinner size="xs" />
                  ) : (
                    <UnlinkIcon />
                  )}
                </Button>
              </div>
            ))}
          </div>
        </details>
      ) : null}
      <div className="space-y-2 border-t border-border/60 pt-4">
        <h3 className="text-xs font-medium">
          {t("Necessary pull requests")}{" "}
          <span className="font-normal text-muted-foreground">
            {summary?.mergedPullRequests ?? 0}/{delivery.scope.requiredPullRequests.length}
          </span>
        </h3>
        {!delivery.scope.requiredPullRequests.length ? (
          <p className="text-xs text-muted-foreground">{t("No pull requests linked yet.")}</p>
        ) : null}
        {delivery.scope.requiredPullRequests.map((url) => (
          <div
            key={url}
            className="flex min-h-10 min-w-0 items-center justify-between gap-2 text-xs"
          >
            <PullRequestGlyph.pullRequest className="size-3.5 shrink-0 text-muted-foreground" />
            <a
              className="min-w-0 flex-1 wrap-anywhere hover:underline"
              href={url}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => {
                openChangeRequest(event, url, undefined, environmentId);
              }}
            >
              {pullRequestLabel(url)}
            </a>
            <span className="shrink-0 text-muted-foreground">
              {t(
                delivery.evidence.pullRequests.some((pr) => pr.url === url && pr.merged)
                  ? "Merged"
                  : "Awaiting merge",
              )}
            </span>
          </div>
        ))}
      </div>
      {delivery.issue.provider === "meituan" ? (
        <div className="space-y-2 border-t border-border/60 pt-4">
          <h3 className="text-xs font-medium">{t("MCM releases")}</h3>
          {delivery.scope.changedServices.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t(
                delivery.scope.confirmedRevision === delivery.scope.revision
                  ? "No MCM changed services required (PR-only delivery)."
                  : "No MCM changed services (PR-only delivery). After confirmation, merging all required pull requests will complete this delivery without an MCM plan.",
              )}
            </p>
          ) : null}
          {delivery.scope.changedServices.map((service) => (
            <div
              key={`${service.appkey}/${service.target}/${service.revision}`}
              className="flex min-h-10 min-w-0 items-start justify-between gap-2 text-xs"
            >
              <span className="min-w-0 break-all">
                {service.appkey}
                <span className="mt-1 block text-2xs text-muted-foreground">
                  {service.target} · {service.revision}
                </span>
              </span>
              <span className="shrink-0 text-muted-foreground">
                {t(
                  delivery.evidence.releases.some(
                    (release) =>
                      release.completed &&
                      release.appkey === service.appkey &&
                      release.target === service.target &&
                      release.revision === service.revision,
                  )
                    ? "Released"
                    : releaseSkipped
                      ? "Release skipped"
                      : "Awaiting release",
                )}
              </span>
            </div>
          ))}
          {delivery.evidence.planIds.map((id) => (
            <p key={id} className="text-xs text-muted-foreground">
              {t("MCM #{id}", { id })}
            </p>
          ))}
          {canManageRelease ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {activeMcmThreadId !== undefined ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: { environmentId, threadId: activeMcmThreadId },
                    })
                  }
                >
                  {t("Open MCM session")}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="default"
                  disabled={!canCreateMcm || busyAction !== null || !enabled}
                  onClick={() => void handleCreateMcm()}
                >
                  {busyAction === "create_mcm" ? <Spinner size="xs" /> : null}
                  {t("Create MCM")}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={!canSkipRelease || !canRefresh || busyAction !== null || !enabled}
                onClick={() => void handleSkipRelease()}
              >
                {busyAction === "skip_release" ? <Spinner size="xs" /> : null}
                {t("Skip release & finish")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {!item.archived &&
      delivery.scope.confirmedRevision !== delivery.scope.revision &&
      delivery.scope.requiredPullRequests.length > 0 ? (
        <div className="space-y-2 border-t border-border/60 pt-4">
          <p className="text-xs text-muted-foreground">
            {t("Required pull requests: {merged}/{total} merged", {
              merged: mergedPullRequests,
              total: delivery.scope.requiredPullRequests.length,
            })}
          </p>
          {delivery.issue.provider === "meituan" ? (
            <p className="text-xs text-muted-foreground">
              {delivery.scope.changedServices.length === 0
                ? t("No MCM changed services (PR-only delivery).")
                : delivery.scope.changedServices.length === 1
                  ? t("{count} changed service", { count: delivery.scope.changedServices.length })
                  : t("{count} changed services", {
                      count: delivery.scope.changedServices.length,
                    })}
            </p>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={!canRefresh || busyAction !== null || item.archived}
            onClick={() => void handleConfirmScope()}
          >
            {busyAction === "confirm_scope" ? <Spinner size="xs" /> : null}
            {t("Confirm delivery scope")}
          </Button>
        </div>
      ) : null}
      {enabled &&
      !item.archived &&
      delivery.issue.provider === "meituan" &&
      effectiveTransitions.length > 0 ? (
        <details
          key={needsCompletionState ? "completion-required" : "completion-optional"}
          open={needsCompletionState || undefined}
          className="border-t border-border/60 pt-3"
        >
          <summary className="cursor-pointer text-xs font-medium">
            {t("Completed workflow state")}
          </summary>
          <div className="mt-3 space-y-2">
            <IssueSelect
              label={t("Completed workflow state")}
              value={completionState}
              options={[
                { value: "", label: t("Choose completed state") },
                ...effectiveTransitions.filter((transition) => transition.category === "DONE"),
              ]}
              onChange={(value) => setCompletionDraft({ itemId: item.id, value })}
            />
            <Button
              size="xs"
              disabled={!canRefresh || busyAction !== null || !completionState || item.archived}
              onClick={() => void handleCompletionState()}
            >
              {busyAction === "completion_state" ? <Spinner size="xs" /> : null}
              {t("Save")}
            </Button>
          </div>
        </details>
      ) : null}
      {delivery.lastSyncedAt ? (
        <p className="text-2xs text-muted-foreground">
          {t("Last synced")}: {new Date(delivery.lastSyncedAt).toLocaleString()}
        </p>
      ) : null}
    </section>
  );
}
