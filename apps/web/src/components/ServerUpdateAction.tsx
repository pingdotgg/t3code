import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@l3tools/client-runtime/contract-labels";
import { thrownErrorMessage } from "@l3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@l3tools/client-runtime/state/runtime";
import {
  resolveServerUpdateOffer,
  serverUpdateFailureText,
  type ServerUpdateStage,
  type ServerUpdateState,
} from "@l3tools/client-runtime/state/server";
import { msg, useGT, useMessages } from "gt-react";
import { CircleArrowUpIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { m, type MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { EnvironmentPresentation } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsRow } from "./settings/settingsLayout";
import { useSearchableSetting } from "./settings/settingsSearch";
import { serverUpdateButtonState } from "./serverUpdate.logic";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { toastManager } from "./ui/toast";

const UPDATE_STAGE_LABELS: Record<ServerUpdateStage, string> = {
  downloading: msg("Downloading…"),
  installing: msg("Installing update…"),
  resuming: msg("Restarting…"),
};

export function serverUpdateStageLabel(stage: ServerUpdateStage, resolve: MessageResolver) {
  return resolve(UPDATE_STAGE_LABELS[stage]);
}

export function useServerUpdateOffer(environment: EnvironmentPresentation | null) {
  const environmentId = environment?.environmentId ?? null;
  const status = useAtomValue(serverEnvironment.updateStatusAtom(environmentId));
  const canMaintain = useAtomValue(serverEnvironment.updateServer.permissionAtom(environmentId));
  return {
    status,
    offer: resolveServerUpdateOffer(
      status,
      environment?.serverConfig?.environment.serverVersion,
      canMaintain,
    ),
  };
}

export function useServerUpdate() {
  const update = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  return async (
    environment: Pick<EnvironmentPresentation, "environmentId" | "label">,
    targetVersion: string,
  ) => {
    const environmentId = environment.environmentId;
    const state = appAtomRegistry.get(serverEnvironment.updateStateAtom(environmentId));
    if (
      state.status === "running" ||
      !appAtomRegistry.get(serverEnvironment.updateServer.permissionAtom(environmentId))
    )
      return;
    const result = await update({ environmentId, input: { targetVersion } });
    const serverLabel = environment.label;
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: m(msg`${{ serverLabel }} update failed`),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m),
      });
      return false;
    }
    toastManager.add({
      type: "success",
      title: m(msg`${{ serverLabel }} updated`),
      description: m(msg`Reconnected on l3@${{ version: result.value.targetVersion }}.`),
    });
    return true;
  };
}

export function ServerUpdateProgress({
  state,
}: {
  readonly state: Exclude<ServerUpdateState, { status: "idle" }>;
}) {
  const messages = useMessages();
  return state.status === "failed" ? (
    <span className="text-destructive text-xs" role="alert">
      {serverUpdateFailureText(state, messages)}
    </span>
  ) : (
    <span className="text-muted-foreground text-xs" role="status">
      {serverUpdateStageLabel(state.stage, messages)}
    </span>
  );
}

export function ServerUpdateAction({
  environment,
  appearance = "button",
  label,
  variant = "outline",
}: {
  readonly environment: EnvironmentPresentation;
  readonly appearance?: "button" | "icon";
  readonly label?: string | undefined;
  readonly variant?: ComponentProps<typeof Button>["variant"];
}) {
  const gt = useGT();
  const messages = useMessages();
  const { offer } = useServerUpdateOffer(environment);
  const state = useAtomValue(serverEnvironment.updateStateAtom(environment.environmentId));
  const update = useServerUpdate();
  const denial = managedUpdatesDenial(environment.serverConfig?.managedPolicy, messages);
  const action = serverUpdateButtonState(
    offer,
    state,
    environment.connection.phase === "connected",
    denial !== undefined,
  );
  if (action.kind === "progress") return <ServerUpdateProgress state={action.state} />;
  if (action.kind === "hidden") return null;
  if (action.kind === "manual") {
    return (
      <span className="max-w-48 break-words text-muted-foreground text-xs">
        {action.reason ?? gt`Update manually`}
      </span>
    );
  }

  const actionLabel = label ?? gt`Update to ${{ version: action.version }}`;
  const disabledLabel = gt`This connection does not have permission to manage the environment.`;
  const onClick = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Update ${{ environment: environment.label }} to ${{ version: action.version }}? The server will restart and reconnect. Running threads may be interrupted.`,
    );
    if (confirmed) await update(environment, action.version);
  };
  return appearance === "icon" ? (
    <SharedTooltipTrigger
      label={action.disabled ? disabledLabel : actionLabel}
      render={
        <Button
          aria-label={actionLabel}
          disabled={action.disabled}
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => void onClick()}
        />
      }
    >
      <CircleArrowUpIcon className="size-3.5" />
    </SharedTooltipTrigger>
  ) : (
    <Button
      disabled={action.disabled}
      size="xs"
      variant={variant}
      title={action.disabled ? disabledLabel : undefined}
      onClick={() => void onClick()}
    >
      {actionLabel}
    </Button>
  );
}

export function ServerUpdateSettingsRow({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const messages = useMessages();
  const { status, offer } = useServerUpdateOffer(environment);
  const state = useAtomValue(serverEnvironment.updateStateAtom(environment.environmentId));
  const config = environment.serverConfig;
  const connected = environment.connection.phase === "connected";
  const supported = config?.environment.capabilities.serverUpdateStatus === true;
  const denial = managedUpdatesDenial(config?.managedPolicy, messages);
  const description =
    denial ??
    (!connected
      ? gt`Connect this environment to manage it.`
      : !supported
        ? gt`Update manually`
        : offer.kind === "check-error"
          ? (offer.reason ?? gt`Could not check for updates.`)
          : offer.kind === "checking"
            ? gt`Checking for updates…`
            : offer.kind === "up-to-date"
              ? gt`You are up to date.`
              : offer.kind === "no-release"
                ? gt`No newer version is available yet.`
                : gt`Version ${{ version: offer.version }} is available.`);
  return (
    <SettingsRow
      {...setting("server-update")}
      description={
        <>
          {description}
          {state.status === "failed" ? <ServerUpdateProgress state={state} /> : null}
        </>
      }
      control={
        <>
          <ServerUpdateAction environment={environment} />
          {connected && supported && denial === undefined && state.status !== "running" ? (
            <Button
              variant="outline"
              size="xs"
              disabled={status.waiting}
              onClick={() =>
                serverEnvironment.refreshUpdateStatus(appAtomRegistry, environment.environmentId)
              }
            >
              {gt`Check for updates`}
            </Button>
          ) : null}
        </>
      }
    />
  );
}
