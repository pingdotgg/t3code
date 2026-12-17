import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type { OrchestrationV2ArchiveOlderThreadsResult } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ArchiveIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { create } from "zustand";

import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useClientSettings } from "../hooks/useSettings";
import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import { useOwnerWindow } from "../lib/ownerWindow";
import { randomUUID } from "../lib/utils";
import { orchestrationEnvironment } from "../state/orchestration";
import { useAtomCommand } from "../state/use-atom-command";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { resolveThreadRouteRef } from "../threadRoutes";
import { formatDateTimeTimestamp } from "../timestampFormat";
import {
  aggregateArchiveOlderExecution,
  aggregateArchiveOlderPreview,
  computeArchiveOlderTotal,
  totalArchiveOlderSkipped,
  type AggregatedArchiveOlderPreview,
  type ArchiveOlderEnvironmentTarget,
  type ArchiveOlderExcludedEnvironment,
  type ArchiveOlderScopeSummary,
  type ArchiveOlderThreadsPlanRequest,
} from "./archiveOlderThreads.logic";
import { DialogWindow } from "./DialogWindow";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Spinner } from "./ui/spinner";
import { stackedThreadToast, toastManager } from "./ui/toast";

const LIST_PLACEMENT_UNDO_KINDS = ["settle", "snooze", "pin"];

const useArchiveOlderRequest = create<{
  request: (ArchiveOlderThreadsPlanRequest & { readonly key: string }) | null;
}>(() => ({ request: null }));

export function openArchiveOlderThreadsDialog(request: ArchiveOlderThreadsPlanRequest) {
  useArchiveOlderRequest.setState({ request: { ...request, key: randomUUID() } });
}

export function ArchiveOlderThreadsDialogHost() {
  const request = useArchiveOlderRequest((state) => state.request);
  const [retryCount, setRetryCount] = useState(0);
  if (!request) return null;
  const close = () => {
    if (useArchiveOlderRequest.getState().request === request) {
      useArchiveOlderRequest.setState({ request: null });
    }
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <ArchiveOlderThreadsDialog
        key={`${request.key}:${retryCount}`}
        request={request}
        close={close}
        onRetry={() => setRetryCount((count) => count + 1)}
      />
    </DialogWindow>
  );
}

type PreviewState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | {
      readonly status: "ready";
      readonly preview: AggregatedArchiveOlderPreview;
      readonly perEnv: ReadonlyArray<{
        readonly env: ArchiveOlderEnvironmentTarget;
        readonly result: OrchestrationV2ArchiveOlderThreadsResult;
      }>;
    };

function ScopeLabel({
  scope,
  environmentCount,
}: {
  readonly scope: ArchiveOlderScopeSummary;
  readonly environmentCount: number;
}) {
  const gt = useGT();
  const baseLabel = (() => {
    switch (scope.kind) {
      case "all-projects":
        return gt`All projects`;
      case "no-project":
        return scope.excludeAgentCreated
          ? gt`No project (excluding agent-started)`
          : gt`No project`;
      case "projects": {
        if (scope.names.length === 1) return scope.names[0]!;
        if (scope.names.length === 2) {
          return gt`${{ first: scope.names[0]! }}, ${{ second: scope.names[1]! }}`;
        }
        const remaining = scope.names.length - 2;
        return gt`${{ first: scope.names[0]! }}, ${{ second: scope.names[1]! }}, and ${plural(
          { count: remaining },
          { one: part`${{ count: remaining }} more`, other: part`${{ count: remaining }} more` },
        )}`;
      }
    }
  })();

  if (environmentCount <= 1) return <>{baseLabel}</>;
  return (
    <>
      {gt`${{ scope: baseLabel }} · ${plural(
        { count: environmentCount },
        {
          one: part`${{ count: environmentCount }} environment`,
          other: part`${{ count: environmentCount }} environments`,
        },
      )}`}
    </>
  );
}

function ExcludedEnvironmentItem({
  environment,
}: {
  readonly environment: ArchiveOlderExcludedEnvironment;
}) {
  const gt = useGT();
  switch (environment.reason) {
    case "unsupported":
      return <li>{gt`${{ environment: environment.label }} (server update required)`}</li>;
    case "read-only":
      return <li>{gt`${{ environment: environment.label }} (read-only connection)`}</li>;
    case "offline":
      return <li>{gt`${{ environment: environment.label }} (offline)`}</li>;
  }
}

function ArchiveOlderThreadsDialog({
  request,
  close,
  onRetry,
}: {
  readonly request: ArchiveOlderThreadsPlanRequest;
  readonly close: () => void;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const view = useOwnerWindow();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const handleNewThread = useNewThreadHandler();
  const runArchiveOlder = useAtomCommand(orchestrationEnvironment.archiveOlderThreads, {
    reportFailure: false,
  });

  const [includeAnchor, setIncludeAnchor] = useState(false);
  const [busy, setBusy] = useState(false);
  const [previewState, setPreviewState] = useState<PreviewState>(() =>
    request.environments.length === 0
      ? {
          status: "ready",
          preview: {
            olderEligibleCount: 0,
            skipped: { running: 0, delegatedTasks: 0, pinned: 0, unavailable: 0 },
            anchorStatus: "unavailable",
          },
          perEnv: [],
        }
      : { status: "loading" },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads dry-run archive counts from each target server when the dialog opens
  useEffect(() => {
    if (request.environments.length === 0) return;
    let cancelled = false;

    void Promise.all(
      request.environments.map(async (env) => ({
        env,
        result: await runArchiveOlder({
          environmentId: env.environmentId,
          input: { dryRun: true, target: env.target },
        }),
      })),
    ).then((responses) => {
      if (cancelled) return;
      for (const response of responses) {
        if (response.result._tag === "Failure") {
          if (isAtomCommandInterrupted(response.result)) return;
          const error = squashAtomCommandFailure(response.result);
          setPreviewState({
            status: "error",
            message: thrownErrorMessage(error, m) ?? gt`Could not count matching threads.`,
          });
          return;
        }
      }
      const perEnv = responses.map((response) => ({
        env: response.env,
        result: (response.result as Extract<typeof response.result, { readonly _tag: "Success" }>)
          .value,
      }));
      const preview = aggregateArchiveOlderPreview(
        perEnv.map(({ env, result }) => ({ ownsAnchor: env.ownsAnchor, result })),
      );
      setPreviewState({ status: "ready", preview, perEnv });
    });

    return () => {
      cancelled = true;
    };
  }, [gt, m, request.environments, runArchiveOlder]);

  const anchorEligible =
    previewState.status === "ready" && previewState.preview.anchorStatus === "eligible";
  const effectiveIncludeAnchor = includeAnchor && anchorEligible;
  const totalToArchive =
    previewState.status === "ready"
      ? computeArchiveOlderTotal(previewState.preview, effectiveIncludeAnchor)
      : 0;
  const skippedTotal =
    previewState.status === "ready" ? totalArchiveOlderSkipped(previewState.preview.skipped) : 0;

  const formattedCutoff =
    request.anchor.cutoffIso === null
      ? null
      : formatDateTimeTimestamp(request.anchor.cutoffIso, timestampFormat);

  const openArchiveSettings = () => {
    if (view !== window) void window.desktopBridge?.revealWindow();
    void router.navigate({ to: "/settings/archived" });
  };

  const describeSkippedToast = (skipped: {
    readonly running: number;
    readonly delegatedTasks: number;
    readonly pinned: number;
    readonly unavailable: number;
  }): string => {
    const total = totalArchiveOlderSkipped(skipped);
    if (total === 0) {
      return gt`Restore archived threads anytime in Settings → Archive.`;
    }
    const activeKinds = [
      skipped.running > 0 ? "running" : null,
      skipped.delegatedTasks > 0 ? "delegated" : null,
      skipped.pinned > 0 ? "pinned" : null,
      skipped.unavailable > 0 ? "unavailable" : null,
    ].filter((kind): kind is NonNullable<typeof kind> => kind !== null);

    if (activeKinds.length === 1) {
      switch (activeKinds[0]) {
        case "running":
          return gt`${plural(
            { count: total },
            {
              one: part`Skipped ${{ count: total }} running thread.`,
              other: part`Skipped ${{ count: total }} running threads.`,
            },
          )} Restore archived threads in Settings → Archive.`;
        case "delegated":
          return gt`${plural(
            { count: total },
            {
              one: part`Skipped ${{ count: total }} thread with running delegated tasks.`,
              other: part`Skipped ${{ count: total }} threads with running delegated tasks.`,
            },
          )} Restore archived threads in Settings → Archive.`;
        case "pinned":
          return gt`${plural(
            { count: total },
            {
              one: part`Skipped ${{ count: total }} pinned thread.`,
              other: part`Skipped ${{ count: total }} pinned threads.`,
            },
          )} Restore archived threads in Settings → Archive.`;
        case "unavailable":
          return gt`${plural(
            { count: total },
            {
              one: part`Skipped ${{ count: total }} thread that changed or was already archived.`,
              other: part`Skipped ${{ count: total }} threads that changed or were already archived.`,
            },
          )} Restore archived threads in Settings → Archive.`;
      }
    }

    return gt`${plural(
      { count: total },
      {
        one: part`Skipped ${{ count: total }} thread (running, pinned, or unavailable).`,
        other: part`Skipped ${{ count: total }} threads (running, pinned, or unavailable).`,
      },
    )} Restore archived threads in Settings → Archive.`;
  };

  const handleConfirm = async () => {
    if (busy || previewState.status !== "ready" || totalToArchive === 0) return;
    setBusy(true);

    const environmentsToRun = previewState.perEnv.filter(
      ({ env, result }) =>
        result.eligibleCount > 0 ||
        (effectiveIncludeAnchor && env.ownsAnchor && result.anchorStatus === "eligible"),
    );
    const untouchedSkipped = previewState.perEnv
      .filter((entry) => !environmentsToRun.includes(entry))
      .map((entry) => entry.result.skipped);

    const responses = await Promise.all(
      environmentsToRun.map(async ({ env }) => ({
        env,
        result: await runArchiveOlder({
          environmentId: env.environmentId,
          input: {
            dryRun: false,
            target:
              effectiveIncludeAnchor && env.ownsAnchor
                ? { ...env.target, includeAnchor: true }
                : env.target,
          },
        }),
      })),
    );

    const succeeded: Array<{
      readonly environmentId: ArchiveOlderEnvironmentTarget["environmentId"];
      readonly result: OrchestrationV2ArchiveOlderThreadsResult;
    }> = [];
    let firstError: unknown = null;
    for (const response of responses) {
      if (response.result._tag === "Success") {
        succeeded.push({
          environmentId: response.env.environmentId,
          result: response.result.value,
        });
      } else if (!isAtomCommandInterrupted(response.result) && firstError === null) {
        firstError = squashAtomCommandFailure(response.result);
      }
    }

    const summary = aggregateArchiveOlderExecution(succeeded, untouchedSkipped);
    for (const environmentId of summary.archivedEnvironmentIds) {
      refreshArchivedThreadsForEnvironment(environmentId);
    }
    if (summary.archivedCount > 0) {
      useThreadSelectionStore.getState().clearSelection();
    }
    if (summary.anchorArchived) {
      const anchorRef = scopeThreadRef(request.anchor.environmentId, request.anchor.threadId);
      const anchorKey = scopedThreadKey(anchorRef);
      for (const kind of LIST_PLACEMENT_UNDO_KINDS) ThreadUndo.invalidate(kind, anchorKey);
      const currentRouteParams =
        router.state.matches[router.state.matches.length - 1]?.params ?? {};
      const currentRouteRef = resolveThreadRouteRef(currentRouteParams);
      if (
        currentRouteRef?.environmentId === anchorRef.environmentId &&
        currentRouteRef.threadId === anchorRef.threadId
      ) {
        await settlePromise(() =>
          handleNewThread(scopeProjectRef(request.anchor.environmentId, request.anchor.projectId)),
        );
      }
    }

    close();

    if (firstError !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            summary.archivedCount > 0
              ? gt`Archived ${plural(
                  { count: summary.archivedCount },
                  {
                    one: part`${{ count: summary.archivedCount }} thread`,
                    other: part`${{ count: summary.archivedCount }} threads`,
                  },
                )}, but another environment failed`
              : gt`Failed to archive older threads`,
          description: thrownErrorMessage(firstError, m) ?? gt`An error occurred.`,
        }),
      );
      return;
    }

    let completionToastId: ReturnType<typeof toastManager.add> | null = null;
    completionToastId = toastManager.add(
      stackedThreadToast({
        type: summary.archivedCount > 0 ? "success" : "info",
        timeout: 8_000,
        title:
          summary.archivedCount > 0
            ? gt`Archived ${plural(
                { count: summary.archivedCount },
                {
                  one: part`${{ count: summary.archivedCount }} thread`,
                  other: part`${{ count: summary.archivedCount }} threads`,
                },
              )}`
            : gt`No threads archived`,
        description: describeSkippedToast(summary.skipped),
        ...(summary.archivedCount > 0
          ? {
              actionVariant: "outline" as const,
              actionProps: {
                children: gt`View archive`,
                onClick: () => {
                  if (completionToastId !== null) toastManager.close(completionToastId);
                  openArchiveSettings();
                },
              },
            }
          : {}),
      }),
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleConfirm();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ArchiveIcon className="size-4" />
                <T>Archive older threads</T>
              </span>
            </DialogTitle>
            <DialogDescription>
              {request.section === "settled" ? (
                <T>
                  Archive settled threads older than &ldquo;<Var>{request.anchor.title}</Var>
                  &rdquo;.
                </T>
              ) : (
                <T>
                  Archive active threads below &ldquo;<Var>{request.anchor.title}</Var>&rdquo;.
                </T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="space-y-2 rounded-lg border bg-muted/35 p-3 text-xs">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-muted-foreground">
                    <T>Section</T>
                  </span>
                  <span className="font-medium text-foreground">
                    {request.section === "settled" ? <T>Settled</T> : <T>Active</T>}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-muted-foreground">
                    <T>Scope</T>
                  </span>
                  <span className="text-right font-medium text-foreground">
                    <ScopeLabel
                      scope={request.scope}
                      environmentCount={request.environments.length}
                    />
                  </span>
                </div>
                {formattedCutoff !== null ? (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-muted-foreground">
                      <T>Cutoff</T>
                    </span>
                    <span className="text-right font-medium text-foreground tabular-nums">
                      {gt`Settled before ${{ timestamp: formattedCutoff }}`}
                    </span>
                  </div>
                ) : null}

                <div className="border-t border-border/60 pt-2">
                  {previewState.status === "loading" ? (
                    <div className="flex items-center gap-2 text-muted-foreground">
                      <Spinner size="xs" />
                      <span>
                        <T>Counting matching threads…</T>
                      </span>
                    </div>
                  ) : previewState.status === "error" ? (
                    <div className="flex items-center justify-between gap-2">
                      <span role="alert" className="text-destructive">
                        {previewState.message}
                      </span>
                      <Button type="button" size="xs" variant="outline" onClick={onRetry}>
                        <T>Retry</T>
                      </Button>
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="text-muted-foreground">
                          <T>Will archive</T>
                        </span>
                        <span className="font-semibold text-foreground tabular-nums">
                          {totalToArchive > 0
                            ? gt`${plural(
                                { count: totalToArchive },
                                {
                                  one: part`${{ count: totalToArchive }} thread`,
                                  other: part`${{ count: totalToArchive }} threads`,
                                },
                              )}`
                            : gt`No eligible threads`}
                        </span>
                      </div>
                      {skippedTotal > 0 ? (
                        <div className="space-y-1 text-muted-foreground">
                          <p className="tabular-nums">
                            {gt`${plural(
                              { count: skippedTotal },
                              {
                                one: part`${{ count: skippedTotal }} thread will be skipped:`,
                                other: part`${{ count: skippedTotal }} threads will be skipped:`,
                              },
                            )}`}
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {previewState.preview.skipped.running > 0 ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 tabular-nums">
                                {gt`${{ count: previewState.preview.skipped.running }} running`}
                              </span>
                            ) : null}
                            {previewState.preview.skipped.delegatedTasks > 0 ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 tabular-nums">
                                {gt`${{ count: previewState.preview.skipped.delegatedTasks }} with running delegated tasks`}
                              </span>
                            ) : null}
                            {previewState.preview.skipped.pinned > 0 ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 tabular-nums">
                                {gt`${{ count: previewState.preview.skipped.pinned }} pinned`}
                              </span>
                            ) : null}
                            {previewState.preview.skipped.unavailable > 0 ? (
                              <span className="rounded bg-muted px-1.5 py-0.5 tabular-nums">
                                {gt`${{ count: previewState.preview.skipped.unavailable }} unavailable`}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default has-data-disabled:opacity-70">
                <Checkbox
                  className="mt-0.5"
                  checked={effectiveIncludeAnchor}
                  disabled={busy || !anchorEligible}
                  onCheckedChange={(checked) => setIncludeAnchor(checked === true)}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium text-foreground">
                    <T>
                      Also archive &ldquo;<Var>{request.anchor.title}</Var>&rdquo;
                    </T>
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {previewState.status !== "ready" ? (
                      <T>By default, this thread stays in the sidebar.</T>
                    ) : previewState.preview.anchorStatus === "eligible" ? (
                      effectiveIncludeAnchor ? (
                        <T>This thread will be archived along with the older ones.</T>
                      ) : (
                        <T>This thread will stay in the sidebar.</T>
                      )
                    ) : previewState.preview.anchorStatus === "running" ? (
                      <T>Skipped because this thread is currently running.</T>
                    ) : previewState.preview.anchorStatus === "delegated_tasks" ? (
                      <T>Skipped because this thread has running delegated tasks.</T>
                    ) : previewState.preview.anchorStatus === "pinned" ? (
                      <T>Skipped because pinned threads are kept.</T>
                    ) : (
                      <T>This thread cannot be archived right now.</T>
                    )}
                  </span>
                </span>
              </label>

              {request.excludedEnvironments.length > 0 ? (
                <div className="rounded-lg border border-warning/30 bg-warning/8 p-2.5 text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">
                    <T>Not included from this scope:</T>
                  </p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    {request.excludedEnvironments.map((environment) => (
                      <ExcludedEnvironmentItem
                        key={environment.environmentId}
                        environment={environment}
                      />
                    ))}
                  </ul>
                </div>
              ) : null}

              <p className="text-xs text-muted-foreground">
                <T>Archived threads can be restored anytime in Settings → Archive.</T>
              </p>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={busy || previewState.status !== "ready" || totalToArchive === 0}
            >
              {busy ? (
                <>
                  <Spinner size="xs" />
                  <T>Archiving…</T>
                </>
              ) : totalToArchive > 0 ? (
                gt`Archive ${plural(
                  { count: totalToArchive },
                  {
                    one: part`${{ count: totalToArchive }} thread`,
                    other: part`${{ count: totalToArchive }} threads`,
                  },
                )}`
              ) : (
                <T>Archive</T>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
