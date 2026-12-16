import {
  LINEAR_AGENT_RETURN_INSTALLED,
  LINEAR_AGENT_RETURN_PARAM,
  linearAgentInstallCallback,
} from "@t3tools/client-runtime/linear-agent/presentation";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, LinearAgentInstall } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { linearAgentEnvironment } from "../../state/linearAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";

/** The server's own words for a failed Linear agent request, else the fallback. */
export function linearAgentFailureText(
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
): string {
  const error = squashAtomCommandFailure(result);
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message) || fallback
    : fallback;
}

export function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly hint?: ReactNode;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={htmlFor}>{label}</Label>
        {hint ? <span className="text-2xs text-muted-foreground/80">{hint}</span> : null}
      </div>
      {children}
    </div>
  );
}

function CopyButton({ value, label }: { readonly value: string; readonly label: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost-muted"
      aria-label={isCopied ? gt`Copied` : label}
      onClick={() => copyToClipboard(value, undefined)}
    >
      {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
    </Button>
  );
}

/** A value to paste somewhere else, with its copy button. */
export function CopyRow({
  label,
  value,
  multiline = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly multiline?: boolean;
}) {
  const gt = useGT();
  return (
    <div className="flex items-start justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
      <div className="min-w-0 flex-1">
        <div className="text-2xs text-muted-foreground">{label}</div>
        <code
          className={
            multiline
              ? "block whitespace-pre-wrap break-all font-mono text-xs"
              : "block truncate font-mono text-xs"
          }
        >
          {value}
        </code>
      </div>
      <CopyButton value={value} label={gt`Copy ${{ name: label }}`} />
    </div>
  );
}

/** Remembers which host the install was started for, because the page reloads on the way back. */
export const LINEAR_AGENT_INSTALL_ENV_KEY = "j4code.linearAgent.installEnvironment";

/** Install (or reconnect) a workspace through Linear's authorize page, and disconnect one. */
export function useLinearAgentWorkspaceActions(
  environmentId: EnvironmentId,
  onFailure: (text: string | null) => void,
) {
  const gt = useGT();
  const startInstall = useAtomCommand(linearAgentEnvironment.startInstall, {
    reportFailure: false,
  });
  const disconnect = useAtomCommand(linearAgentEnvironment.disconnectWorkspace, {
    reportFailure: false,
  });
  const [installing, setInstalling] = useState(false);

  const install = async () => {
    setInstalling(true);
    onFailure(null);
    const returnTo = isElectron
      ? undefined
      : `${window.location.origin}${window.location.pathname}?${LINEAR_AGENT_RETURN_PARAM}=${LINEAR_AGENT_RETURN_INSTALLED}`;
    const result = await startInstall({
      environmentId,
      input: {
        callback: linearAgentInstallCallback(window.location.hostname),
        ...(returnTo === undefined ? {} : { returnTo }),
      },
    });
    if (result._tag !== "Success") {
      onFailure(linearAgentFailureText(result, gt`Could not start the install.`));
      setInstalling(false);
      return;
    }
    if (isElectron) {
      // The desktop window stays on the app; the status stream shows the workspace once installed.
      window.open(result.value.authorizeUrl, "_blank", "noopener,noreferrer");
      setInstalling(false);
      return;
    }
    window.sessionStorage.setItem(LINEAR_AGENT_INSTALL_ENV_KEY, environmentId);
    window.location.assign(result.value.authorizeUrl);
  };

  const confirmDisconnect = async (workspace: LinearAgentInstall) => {
    const message = gt`Disconnect ${{ workspace: workspace.organizationName }}?\nThis revokes J4's access to the workspace, ends its active Linear sessions and deletes its team routes.`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    onFailure(null);
    const result = await disconnect({
      environmentId,
      input: { organizationId: workspace.organizationId },
    });
    if (result._tag !== "Success")
      onFailure(linearAgentFailureText(result, gt`Could not disconnect the workspace.`));
  };

  return { installing, install, confirmDisconnect };
}

/** A workspace's state badge, Reconnect when its tokens no longer work, and Disconnect. */
export function WorkspaceActions({
  workspace,
  showConnected,
  disabled,
  canReconnect,
  onReconnect,
  onDisconnect,
}: {
  readonly workspace: LinearAgentInstall;
  readonly showConnected: boolean;
  readonly disabled: boolean;
  /** False while an install is starting, or before the app's secrets are saved. */
  readonly canReconnect: boolean;
  readonly onReconnect: () => void;
  readonly onDisconnect: () => void;
}) {
  const gt = useGT();
  const connected = workspace.status === "connected";
  return (
    <span className="flex shrink-0 items-center gap-2">
      {connected && !showConnected ? null : (
        <Badge variant={connected ? "success" : "warning"} size="sm">
          {connected
            ? gt`Connected`
            : workspace.status === "needs-reconnect"
              ? gt`Needs reconnect`
              : gt`Revoked: reconnect`}
        </Badge>
      )}
      {connected ? null : (
        <Button
          size="xs"
          variant="outline"
          disabled={disabled || !canReconnect}
          onClick={onReconnect}
        >
          <T>Reconnect</T>
        </Button>
      )}
      <Button size="xs" variant="ghost-destructive" disabled={disabled} onClick={onDisconnect}>
        <T>Disconnect workspace</T>
      </Button>
    </span>
  );
}
