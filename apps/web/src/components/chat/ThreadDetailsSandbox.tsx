import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SandboxPublishedUrl, SandboxStatusInput } from "@t3tools/contracts/sandbox";
import {
  formatSandboxUrlDisplayHost,
  normalizeSandboxPublishedUrls,
} from "@t3tools/shared/sandbox/controlPlane";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon, CheckIcon, CopyIcon, GlobeIcon, MoonIcon, SunIcon } from "lucide-react";
import { useState } from "react";

import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { sandboxEnvironment } from "../../state/sandbox";
import type { SandboxSleepState } from "../../state/sandbox.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

const EMPTY_SANDBOX_STATUS_INPUT: SandboxStatusInput = {};

function SandboxUrlRow(props: { readonly entry: SandboxPublishedUrl; readonly showName: boolean }) {
  const gt = useGT();
  const messages = useMessages();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("sandbox URL"),
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy URL`,
          description: thrownErrorMessage(error, messages) ?? undefined,
        }),
      );
    },
  });
  const host = formatSandboxUrlDisplayHost(props.entry.url);
  const label = props.showName ? `${props.entry.name} · ${host}` : host;

  return (
    <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
      <SharedTooltipTrigger
        label={props.entry.url}
        render={
          <ThreadDetailsControl
            part="primary"
            variant="ghost"
            size="sm"
            aria-label={gt`Open ${{ url: label }}`}
            render={<a href={props.entry.url} target="_blank" rel="noopener noreferrer" />}
          />
        }
      >
        <GlobeIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
          {label}
        </span>
      </SharedTooltipTrigger>
      <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
      <SharedTooltipTrigger
        label={isCopied ? gt`Copied` : gt`Copy URL`}
        render={
          <ThreadDetailsControl
            part="secondary"
            variant="ghost"
            size="sm"
            aria-label={isCopied ? gt`Copied ${{ url: label }}` : gt`Copy ${{ url: label }}`}
            onClick={() => copyToClipboard(props.entry.url, undefined)}
          />
        }
      >
        {isCopied ? (
          <CheckIcon aria-hidden className="size-3.5 text-success-foreground" />
        ) : (
          <CopyIcon aria-hidden className="size-3.5 text-muted-foreground" />
        )}
      </SharedTooltipTrigger>
    </div>
  );
}

/** The thread's sandbox and its sleep state, with the action that flips it. */
export function ThreadDetailsSandbox(props: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sleepState: SandboxSleepState | null;
  readonly onWake: (() => void) | undefined;
  readonly busy: boolean;
  readonly showIdentity?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  const displayName = displaySandboxName(props.sandboxName, sandboxNameScript);
  const navigate = useNavigate();
  const sleepSandbox = useAtomCommand(sandboxEnvironment.sleep, { reportFailure: false });
  const [sleeping, setSleeping] = useState(false);
  const status = useAtomValue(
    sandboxEnvironment.status({
      environmentId: props.hostEnvironmentId,
      input: EMPTY_SANDBOX_STATUS_INPUT,
    }),
  );
  const sandbox = selectEnvironmentQueryData(status)?.sandboxes.find(
    (candidate) => candidate.name === props.sandboxName,
  );
  const profile = sandbox?.profile;
  const showIdentity = props.showIdentity ?? false;

  const state = sleeping ? "sleeping" : props.busy ? "waking" : (props.sleepState ?? "awake");
  const urls = state === "deleted" ? [] : normalizeSandboxPublishedUrls(sandbox?.urls);

  const handleSleep = async () => {
    setSleeping(true);
    const result = await sleepSandbox({
      environmentId: props.hostEnvironmentId,
      input: { name: props.sandboxName, ...(profile ? { profile } : {}) },
    });
    setSleeping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not sleep ${{ sandbox: displayName }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
    }
  };

  const statusLabel =
    state === "asleep"
      ? gt`Asleep`
      : state === "waking"
        ? gt`Waking…`
        : state === "sleeping"
          ? gt`Going to sleep…`
          : state === "deleted"
            ? gt`Deleted · This chat is read-only`
            : gt`Awake`;
  const statusTooltip =
    state === "asleep"
      ? gt`Asleep · Wakes when you send a message`
      : state === "deleted"
        ? gt`Deleted · This chat is read-only`
        : null;

  const action =
    state === "asleep" && props.onWake ? (
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        part="meta"
        aria-label={gt`Wake ${{ sandbox: displayName }}`}
        onClick={props.onWake}
      >
        <SunIcon aria-hidden className="size-3.5" />
        <T>Wake</T>
      </ThreadDetailsControl>
    ) : state === "awake" ? (
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        part="meta"
        aria-label={gt`Sleep ${{ sandbox: displayName }}`}
        onClick={() => void handleSleep()}
      >
        <MoonIcon aria-hidden className="size-3.5" />
        <T>Sleep</T>
      </ThreadDetailsControl>
    ) : null;

  const statusTextClass = cn(
    "min-w-0 flex-1 truncate text-2xs leading-4",
    state === "asleep"
      ? "text-warning-foreground"
      : state === "deleted"
        ? "text-error-foreground"
        : "text-muted-foreground",
  );

  return (
    <div className="flex flex-col" data-sandbox-status={state}>
      {showIdentity ? (
        <div className={cn("flex items-center", THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS)}>
          {state === "waking" || state === "sleeping" ? (
            <span className="flex shrink-0 text-primary">
              <Spinner aria-hidden size="md" />
            </span>
          ) : state === "asleep" ? (
            <MoonIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
          ) : (
            <BoxIcon
              aria-hidden
              className={cn(
                THREAD_DETAILS_PANEL_ICON_CLASS,
                state === "deleted" ? "text-error-foreground" : "text-primary",
              )}
            />
          )}
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={cn("min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
              {displayName}
            </span>
            {state === "awake" ? (
              <span aria-hidden className="size-2 shrink-0 rounded-full bg-success" />
            ) : null}
          </span>
        </div>
      ) : null}
      <div className="mb-0.5 flex min-h-6 items-center gap-1.5 ps-9 pe-1">
        {!showIdentity && (state === "waking" || state === "sleeping") ? (
          <span className="flex shrink-0 text-primary">
            <Spinner aria-hidden size="xs" />
          </span>
        ) : null}
        {statusTooltip !== null ? (
          <SharedTooltipTrigger label={statusTooltip} render={<span className={statusTextClass} />}>
            {statusLabel}
          </SharedTooltipTrigger>
        ) : (
          <span className={statusTextClass}>{statusLabel}</span>
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          {action}
          <ThreadDetailsControl
            size="xs"
            variant="ghost"
            part="meta"
            onClick={() => void navigate({ to: "/sandboxes" })}
          >
            <T>Manage</T>
          </ThreadDetailsControl>
        </div>
      </div>
      {urls.length > 0 ? (
        <div className="flex flex-col">
          {urls.map((entry) => (
            <SandboxUrlRow key={entry.url} entry={entry} showName={urls.length > 1} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
