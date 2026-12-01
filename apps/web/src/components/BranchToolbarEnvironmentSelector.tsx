import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { ComposerControl, ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useAtomValue } from "@effect/atom-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { PlusIcon, ScaleIcon } from "lucide-react";
import { memo } from "react";
import { T, useGT, useMessages } from "gt-react";

import { useThreadShell } from "../state/entities";
import { useEnvironment } from "../state/environments";
import { canMoveThreadsAtom, openThreadHandoffDialog } from "../state/threadHandoff";

import { ADD_TO_MACHINE_LABEL_CLASS, type EnvironmentOption } from "./BranchToolbar.logic";
import { ConnectionStatusDot, connectionPhaseDotClassName } from "./ConnectionStatusDot";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectValue,
} from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

interface BranchToolbarEnvironmentSelectorProps {
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  onAddToMachine?: (() => void) | undefined;
  /** A started thread: its locked label shows the machine's health and opens the move dialog. */
  threadRef?: ScopedThreadRef | undefined;
}

// Action values cannot collide with server-minted environment IDs.
const AUTO_VALUE = "action:auto";
const ADD_MACHINE_VALUE = "action:add-machine";
const environmentValue = (id: EnvironmentId) => `env:${id}`;

export const BranchToolbarEnvironmentSelector = memo(function BranchToolbarEnvironmentSelector({
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  environmentId,
  availableEnvironments,
  onEnvironmentChange,
  onAddToMachine,
  threadRef,
}: BranchToolbarEnvironmentSelectorProps) {
  const gt = useGT();
  const m = useMessages();
  const connection = useEnvironment(environmentId)?.connection ?? null;
  const handoff = useThreadShell(threadRef ?? null)?.handoff;
  const canMoveThreads = useAtomValue(canMoveThreadsAtom(environmentId));
  const composerFloatingLayerProps = useComposerMenuProps();
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.host",
  );
  const activeEnvironment =
    availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;

  const environmentItems = [
    ...(onAutoEnvironment
      ? [{ value: AUTO_VALUE, label: autoEnvironmentLabel ?? gt("Auto balance") }]
      : []),
    ...availableEnvironments.map((env) => ({
      value: environmentValue(env.environmentId),
      label: env.label,
    })),
    ...(onAddToMachine ? [{ value: ADD_MACHINE_VALUE, label: gt("Add to another machine") }] : []),
  ];

  // Match the xs control's height and padding: the composer strip has no min-height,
  // and its glass seam assumes that height even when this label is the only control.
  if (envLocked || (onEnvironmentChange === undefined && onAddToMachine === undefined)) {
    const label = activeEnvironment?.label ?? gt("Run on");
    const status = connection === null ? null : connectionStatusTitle(connection, m);
    const onMove =
      threadRef !== undefined && canMoveThreads && threadCanStartHandoff(handoff)
        ? () => openThreadHandoffDialog(threadRef)
        : undefined;
    const content = (
      <>
        <EnvironmentMachineIcon
          kind={activeEnvironment?.machine ?? "server"}
          className="size-3 shrink-0"
        />
        <ComposerContextLabel>{label}</ComposerContextLabel>
        {threadRef === undefined ? null : (
          <ConnectionStatusDot
            dotClassName={connectionPhaseDotClassName(connection?.phase ?? "offline")}
          />
        )}
      </>
    );
    const lockedRow = onMove ? (
      <ComposerControl
        size="xs"
        className="min-w-0 max-w-full"
        aria-haspopup="dialog"
        onClick={onMove}
        data-composer-context-control
      >
        {content}
      </ComposerControl>
    ) : (
      <span
        className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
      >
        {content}
      </span>
    );
    return (
      <SharedTooltipTrigger
        render={lockedRow}
        label={[label, status, onMove ? gt("Continue on another machine…") : null]
          .filter(Boolean)
          .join(" · ")}
      />
    );
  }

  return (
    <Select
      modal={false}
      value={autoEnvironmentLabel ? AUTO_VALUE : environmentValue(environmentId)}
      onValueChange={(value) => {
        if (value === ADD_MACHINE_VALUE) {
          onAddToMachine?.();
        } else if (value === AUTO_VALUE) {
          onAutoEnvironment?.();
        } else if (value?.startsWith("env:")) {
          onEnvironmentChange?.(value.slice(4) as EnvironmentId);
        }
      }}
      items={environmentItems}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size="xs"
            className="min-w-0 max-w-full"
            aria-label={gt("Run on")}
            data-composer-shortcut="composer.host"
            data-composer-context-control
          />
        }
        label={
          <>
            {autoEnvironmentLabel ?? activeEnvironment?.label ?? gt("Run on")}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {autoEnvironmentLabel ? (
          <ScaleIcon className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <EnvironmentMachineIcon
            kind={activeEnvironment?.machine ?? "server"}
            className="size-3 shrink-0"
          />
        )}
        <ComposerContextLabel>
          <SelectValue />
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup alignItemWithTrigger={false} {...composerFloatingLayerProps}>
        <SelectGroup>
          <SelectGroupLabel>
            <T>Run on</T>
          </SelectGroupLabel>
          {onAutoEnvironment && (
            <SelectItem
              value={AUTO_VALUE}
              onClick={() => {
                if (autoEnvironmentLabel) onAutoEnvironment?.();
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <ScaleIcon className="size-3" aria-hidden="true" />
                {autoEnvironmentLabel ?? gt("Auto balance")}
              </span>
            </SelectItem>
          )}
          {availableEnvironments.map((env) => (
            <SelectItem
              key={env.environmentId}
              value={environmentValue(env.environmentId)}
              disabled={onEnvironmentChange === undefined && env.environmentId !== environmentId}
            >
              <span className="inline-flex items-center gap-1.5">
                <EnvironmentMachineIcon kind={env.machine} className="size-3" />
                {env.label}
              </span>
            </SelectItem>
          ))}
          {onAddToMachine ? (
            <SelectItem value={ADD_MACHINE_VALUE}>
              <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                <PlusIcon aria-hidden="true" className="size-3" />
                <T>Add to another machine</T>
              </span>
            </SelectItem>
          ) : null}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});
