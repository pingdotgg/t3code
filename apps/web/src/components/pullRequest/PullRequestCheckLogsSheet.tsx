import {
  isFailingPullRequestCheck,
  pullRequestCheckLogText,
  selectPullRequestCheckLogEntry,
} from "@t3tools/client-runtime/pull-request-checks";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
  type PullRequestCheck,
  type PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
} from "@t3tools/shared/terminalOutput";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon, RefreshCwIcon, RotateCwIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useTheme } from "~/hooks/useTheme";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { openOnHostLabel } from "./pullRequestLinkContextMenu";
import { PullRequestCheckStatusIcon, pullRequestCheckStatusLabel } from "./pullRequestPresentation";

export function PullRequestCheckLogsSheet({
  open,
  onOpenChange,
  environmentId,
  reference,
  provider,
  check,
  threadRef,
  superseded = false,
  canRerun = false,
  rerunning = false,
  onRerun,
  onRefreshChecks,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly provider: SourceControlProviderKind;
  readonly check: PullRequestCheck | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly superseded?: boolean;
  readonly canRerun?: boolean;
  readonly rerunning?: boolean;
  readonly onRerun?: (check: PullRequestCheck) => void;
  readonly onRefreshChecks?: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { resolvedTheme } = useTheme();
  const openLink = useOpenLink(threadRef);
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>({
    onCopy: setCopiedText,
    onError: () => {
      toastManager.add({ type: "error", title: resolve(msg("Could not copy check logs")) });
    },
  });
  const logsQuery = useEnvironmentQuery(
    open && check !== null
      ? pullRequestEnvironment.checkLogs({
          environmentId,
          input: {
            projectId: reference.projectId,
            repository: reference.repository,
            number: reference.number,
            ...(reference.host === undefined ? {} : { host: reference.host }),
            check: check.name,
            ...(check.url ? { url: check.url } : {}),
            tailLines: PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
            cacheStatus: check.status,
          },
        })
      : null,
    resolve,
  );

  const entry = selectPullRequestCheckLogEntry(logsQuery.data?.checks, check);
  const logText = entry?.log ?? "";
  const copyableText =
    terminalOutputPlainText(pullRequestCheckLogText(logText)) || (entry?.detail ?? "");
  const showCopied = isCopied && copiedText === copyableText;
  const externalUrl = entry?.url ?? check?.url ?? null;
  const openOnHostText = openOnHostLabel(sourceControlClients.get(provider), resolve);
  const logRef = useRef<HTMLPreElement>(null);
  const scrolledLogRef = useRef<string | null>(null);
  const scrollKey =
    open && check !== null && logText.length > 0
      ? `${check.name}\0${check.url ?? ""}\0${logText}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls newly loaded or reopened check logs to the tail once per payload
  useLayoutEffect(() => {
    if (scrollKey === null) {
      scrolledLogRef.current = null;
      return;
    }
    const element = logRef.current;
    if (!element || scrolledLogRef.current === scrollKey) return;
    scrolledLogRef.current = scrollKey;
    element.scrollTop = element.scrollHeight;
  }, [scrollKey]);
  // The dialog portal mounts a commit after opening, after the effect above ran for cached logs.
  const attachLog = (element: HTMLPreElement | null) => {
    logRef.current = element;
    if (!element || scrollKey === null || scrolledLogRef.current === scrollKey) return;
    scrolledLogRef.current = scrollKey;
    element.scrollTop = element.scrollHeight;
  };

  const handleRefresh = () => {
    logsQuery.refresh();
    onRefreshChecks?.();
  };

  const openExternal = () => {
    if (!externalUrl) return;
    void openLink(externalUrl).catch((error: unknown) => {
      console.error(error);
      toastManager.add({ type: "error", title: resolve(msg("Unable to open check details")) });
    });
  };

  // Parse after all hooks to preserve the text/theme compiler cache.
  const spans =
    logText.length > 0
      ? terminalOutputSpans(pullRequestCheckLogText(logText), TERMINAL_PALETTES[resolvedTheme])
      : [];
  const showRerun =
    !superseded &&
    canRerun &&
    onRerun !== undefined &&
    check !== null &&
    isFailingPullRequestCheck(check);

  return (
    <Dialog open={open && check !== null} onOpenChange={onOpenChange}>
      <DialogPopup className="h-[min(82vh,760px)] max-w-4xl">
        <div className="border-b border-border/60 pr-10">
          <DialogHeader>
            <div className="flex min-w-0 items-center gap-2">
              {check ? <PullRequestCheckStatusIcon status={check.status} /> : null}
              <DialogTitle>
                <span className="block truncate">
                  {check?.name ?? gt({ context: "CI check logs sheet title" })`Check logs`}
                </span>
              </DialogTitle>
            </div>
            {check ? (
              <DialogDescription>
                {pullRequestCheckStatusLabel(check, resolve)}
                {check.description ? ` · ${check.description}` : ""}
              </DialogDescription>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <Button
                size="xs"
                variant="outline"
                disabled={logsQuery.isPending}
                onClick={handleRefresh}
              >
                <RefreshCwIcon aria-hidden className="size-3" />
                <T context="verb, button">Refresh</T>
              </Button>
              {copyableText.length > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => copyToClipboard(copyableText, copyableText)}
                >
                  {showCopied ? (
                    <CheckIcon aria-hidden className="size-3" />
                  ) : (
                    <CopyIcon aria-hidden className="size-3" />
                  )}
                  {showCopied ? gt`Copied` : gt({ context: "verb, copy text" })`Copy`}
                </Button>
              ) : null}
              {showRerun ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={rerunning}
                  onClick={() => onRerun(check)}
                >
                  <RotateCwIcon aria-hidden className="size-3" />
                  {rerunning ? gt`Re-running…` : gt({ context: "verb, re-run CI check" })`Re-run`}
                </Button>
              ) : null}
              {externalUrl ? (
                <Button size="xs" variant="ghost" onClick={openExternal}>
                  <ExternalLinkIcon aria-hidden className="size-3" />
                  {openOnHostText}
                </Button>
              ) : null}
            </div>
          </DialogHeader>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-2 px-6 py-4">
          {superseded ? (
            <p className="rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <T>This check is no longer in the latest run.</T>
            </p>
          ) : null}
          {logsQuery.error !== null && logsQuery.data !== null ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              <span className="min-w-0 flex-1">{logsQuery.error}</span>
              <Button
                size="xs"
                variant="outline"
                disabled={logsQuery.isPending}
                onClick={handleRefresh}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}
          {logsQuery.isPending && logsQuery.data === null ? (
            <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
              <Spinner size="sm" />
              <span>
                <T>Loading check logs…</T>
              </span>
            </div>
          ) : logsQuery.error !== null && logsQuery.data === null ? (
            <div className="space-y-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
              <p className="text-destructive">{logsQuery.error}</p>
              <div className="flex items-center gap-2">
                <Button size="xs" variant="outline" onClick={handleRefresh}>
                  <T>Retry</T>
                </Button>
                {externalUrl ? (
                  <Button size="xs" variant="ghost" onClick={openExternal}>
                    <ExternalLinkIcon aria-hidden className="size-3" />
                    {openOnHostText}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : entry === null ? (
            <div className="space-y-2 py-6 text-xs text-muted-foreground">
              <p>
                <T>No log output was returned for this check.</T>
              </p>
              {externalUrl ? (
                <Button size="xs" variant="outline" onClick={openExternal}>
                  <ExternalLinkIcon aria-hidden className="size-3" />
                  {openOnHostText}
                </Button>
              ) : null}
            </div>
          ) : entry.log === null ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              {check?.status === "pending" ? (
                <p className="rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  <T>
                    Logs are not available yet while this job is still running. Open the check on
                    the provider to follow live output.
                  </T>
                </p>
              ) : null}
              {entry.detail ? (
                <pre className="min-h-0 flex-1 overflow-auto rounded-lg border border-border/60 bg-muted/30 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                  {entry.detail}
                </pre>
              ) : check?.status !== "pending" ? (
                <p className="text-xs text-muted-foreground">
                  <T>No log output was returned for this check.</T>
                </p>
              ) : null}
              {externalUrl ? (
                <div>
                  <Button size="xs" variant="outline" onClick={openExternal}>
                    <ExternalLinkIcon aria-hidden className="size-3" />
                    {openOnHostText}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              {entry.truncated || entry.detail ? (
                <p className="text-xs text-muted-foreground italic">
                  {entry.detail ? entry.detail : <T>Showing the end of the output.</T>}
                </p>
              ) : null}
              <pre
                ref={attachLog}
                className="min-h-0 flex-1 overflow-auto rounded-lg border border-border/60 bg-muted/30 p-3 font-mono text-xs leading-relaxed whitespace-pre text-foreground"
              >
                {spans.length === 0 ? (
                  <span className="text-muted-foreground italic">
                    <T>No output.</T>
                  </span>
                ) : (
                  spans.map((span, index) =>
                    span.style === null ? (
                      span.text
                    ) : (
                      // Spans never reorder and are rebuilt on each log update.
                      // oxlint-disable-next-line react/no-array-index-key
                      <span key={index} style={span.style}>
                        {span.text}
                      </span>
                    ),
                  )
                )}
              </pre>
            </>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
