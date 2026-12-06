import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { Button } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Switch } from "../../ui/switch";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { SettingsRow } from "../settingsLayout";
import { setBootServiceEnabled, useBootServiceStatus } from "./bootServiceState";
import { bootServiceRowModel, type BootServiceRowModel } from "./bootServiceState.logic";
import { useTurnOnBootService } from "./useTurnOnBootService";

const BACKGROUND_SERVICE_GUIDE_URL =
  "https://github.com/mayberuk/rucode/blob/main/docs/user/background-service.md";

/** The machine's "start RuCode at boot" switch, hidden while the machine is not connected. */
export function BootServiceRow({
  environmentId,
  machineLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { view, platform, refresh } = useBootServiceStatus(environmentId);
  const { turnOn, turnOff, busy, requested, confirmDialog } = useTurnOnBootService(environmentId);
  const canManage = useAtomValue(setBootServiceEnabled.permissionAtom(environmentId));
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    target: {
      target: "linger command",
      unavailableMessage: msg("Clipboard API is unavailable while copying the command."),
      failureMessage: msg("Failed to copy the command to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not copy the command"),
          description: error.message,
        }),
      );
    },
  });
  const model = bootServiceRowModel(view, machineLabel, platform, resolve);
  if (model === null) return null;

  const { control, linger } = model;
  const toggle =
    control?.kind === "switch" ? (
      <Switch
        checked={requested ?? control.checked}
        disabled={control.disabled || busy || !canManage}
        aria-label={model.title}
        onCheckedChange={(checked) => void (checked ? turnOn() : turnOff())}
      />
    ) : null;

  return (
    <>
      <SettingsRow
        className="rounded-none border-t border-border/60"
        title={model.title}
        description={model.description}
        status={model.status ? <StatusLine status={model.status} /> : null}
        control={
          control?.kind === "retry" ? (
            <Button size="xs" variant="outline" onClick={refresh}>
              <T>Retry</T>
            </Button>
          ) : toggle !== null && !canManage ? (
            <SharedTooltipTrigger
              render={
                <span
                  tabIndex={0}
                  className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  {toggle}
                </span>
              }
              label={gt("This connection can't manage RuCode on {machine}.", {
                machine: machineLabel,
              })}
            />
          ) : (
            toggle
          )
        }
      >
        {linger ? (
          <div className="space-y-1.5 pb-2">
            <p className="text-xs text-muted-foreground">{linger.instruction}</p>
            <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
              <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground select-all">
                {linger.command}
              </code>
              <Button
                size="xs"
                variant="ghost"
                className="shrink-0"
                onClick={() => copyToClipboard(linger.command, undefined)}
              >
                {isCopied ? gt("Copied") : gt("Copy", { $context: "verb, copies a command" })}
              </Button>
            </div>
          </div>
        ) : null}
      </SettingsRow>
      {confirmDialog}
    </>
  );
}

function StatusLine({ status }: { readonly status: NonNullable<BootServiceRowModel["status"]> }) {
  const text =
    status.detail === null ? (
      status.text
    ) : (
      <Tooltip>
        <TooltipTrigger
          payload={status.detail}
          render={
            <span
              tabIndex={0}
              className="rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          {status.text}
        </TooltipTrigger>
        <TooltipPopup side="top" className="whitespace-pre-wrap">
          {status.detail}
        </TooltipPopup>
      </Tooltip>
    );
  return (
    <span
      role="status"
      className={cn(status.tone === "destructive" && "text-destructive-foreground")}
    >
      {text}
      {status.howToFix ? (
        <>
          {" "}
          <a
            href={BACKGROUND_SERVICE_GUIDE_URL}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            <T>How to fix</T>
          </a>
        </>
      ) : null}
    </span>
  );
}
