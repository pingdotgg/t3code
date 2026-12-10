import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, SandboxStatusInput } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon, MoonIcon, SunIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { sandboxEnvironment } from "../../state/sandbox";
import type { SandboxSleepState } from "../../state/sandbox.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const EMPTY_SANDBOX_STATUS_INPUT: SandboxStatusInput = {};

/** The thread's sandbox and its sleep state, with the action that flips it. */
export function ThreadDetailsSandbox(props: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sleepState: SandboxSleepState | null;
  readonly onWake: (() => void) | undefined;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const sleepSandbox = useAtomCommand(sandboxEnvironment.sleep, { reportFailure: false });
  const [sleeping, setSleeping] = useState(false);
  const status = useAtomValue(
    sandboxEnvironment.status({
      environmentId: props.hostEnvironmentId,
      input: EMPTY_SANDBOX_STATUS_INPUT,
    }),
  );
  const profile = selectEnvironmentQueryData(status)?.sandboxes.find(
    (sandbox) => sandbox.name === props.sandboxName,
  )?.profile;

  const state = sleeping ? "sleeping" : props.busy ? "waking" : (props.sleepState ?? "awake");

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
          title: gt`Could not sleep ${{ sandbox: props.sandboxName }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
    }
  };

  const statusLabel =
    state === "asleep"
      ? gt`Asleep · Wakes when you send a message`
      : state === "waking"
        ? gt`Waking…`
        : state === "sleeping"
          ? gt`Going to sleep…`
          : state === "deleted"
            ? gt`Deleted · This chat is read-only`
            : gt`Awake`;

  const action =
    state === "asleep" && props.onWake ? (
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        part="meta"
        aria-label={gt`Wake ${{ sandbox: props.sandboxName }}`}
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
        aria-label={gt`Sleep ${{ sandbox: props.sandboxName }}`}
        onClick={() => void handleSleep()}
      >
        <MoonIcon aria-hidden className="size-3.5" />
        <T>Sleep</T>
      </ThreadDetailsControl>
    ) : null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-sandbox-heading"
      title={gt`Sandbox`}
      actions={
        <ThreadDetailsControl
          size="xs"
          variant="ghost"
          part="meta"
          onClick={() => void navigate({ to: "/sandboxes" })}
        >
          <T>Manage</T>
        </ThreadDetailsControl>
      }
    >
      <div className="flex min-h-10 items-center gap-2.5 px-2.5" data-sandbox-status={state}>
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
              state === "deleted" && "text-error-foreground",
            )}
          />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium leading-4 text-foreground/85">
              {props.sandboxName}
            </span>
            {state === "awake" ? (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
            ) : null}
          </span>
          <span
            className={cn(
              "truncate text-2xs leading-4",
              state === "asleep"
                ? "text-warning-foreground"
                : state === "deleted"
                  ? "text-error-foreground"
                  : "text-muted-foreground",
            )}
          >
            {statusLabel}
          </span>
        </span>
        {action}
      </div>
    </ThreadDetailsSection>
  );
}
