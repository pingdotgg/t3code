import { ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useAtomValue } from "@effect/atom-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import { BoxIcon, LoaderCircleIcon, MoonIcon, PlusIcon, ScaleIcon } from "lucide-react";
import { memo } from "react";
import { T, useGT } from "gt-react";

import { ADD_TO_MACHINE_LABEL_CLASS, type EnvironmentOption } from "./BranchToolbar.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { type SandboxSleepState } from "../state/sandbox.logic";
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
  isSandbox?: boolean | undefined;
  sandboxSleepState?: SandboxSleepState | null | undefined;
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  onAddToMachine?: (() => void) | undefined;
}

function EnvironmentStatusGlyph(props: {
  readonly isAuto: boolean;
  readonly isSandbox: boolean;
  readonly sleepState: SandboxSleepState | null;
  readonly machine: EnvironmentOption["machine"];
}) {
  if (props.isAuto) {
    return <ScaleIcon className="size-3 shrink-0" aria-hidden="true" />;
  }
  if (props.isSandbox) {
    if (props.sleepState === "asleep") {
      return <MoonIcon className="size-3 shrink-0 text-warning-foreground" aria-hidden="true" />;
    }
    if (props.sleepState === "waking") {
      return (
        <LoaderCircleIcon
          className="size-3 shrink-0 animate-spin text-primary"
          aria-hidden="true"
        />
      );
    }
    if (props.sleepState === "deleted") {
      return <BoxIcon className="size-3 shrink-0 text-error-foreground" aria-hidden="true" />;
    }
    return <BoxIcon className="size-3 shrink-0 text-primary" aria-hidden="true" />;
  }
  return <EnvironmentMachineIcon kind={props.machine} className="size-3 shrink-0" />;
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
  isSandbox = false,
  sandboxSleepState = null,
  onEnvironmentChange,
  onAddToMachine,
}: BranchToolbarEnvironmentSelectorProps) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.host",
  );
  const activeEnvironment =
    availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;
  const effectiveSleepState =
    isSandbox && !autoEnvironmentLabel ? (sandboxSleepState ?? null) : null;
  const baseLabel = autoEnvironmentLabel ?? activeEnvironment?.label ?? gt`Run on`;
  const statusSuffix =
    effectiveSleepState === "asleep"
      ? gt`Asleep`
      : effectiveSleepState === "waking"
        ? gt`Waking…`
        : effectiveSleepState === "deleted"
          ? gt`Deleted`
          : null;
  const tooltipBaseLabel = statusSuffix ? `${baseLabel} · ${statusSuffix}` : baseLabel;

  const environmentItems = [
    ...(onAutoEnvironment
      ? [{ value: AUTO_VALUE, label: autoEnvironmentLabel ?? gt`Auto balance` }]
      : []),
    ...availableEnvironments.map((env) => ({
      value: environmentValue(env.environmentId),
      label: env.label,
    })),
    ...(onAddToMachine ? [{ value: ADD_MACHINE_VALUE, label: gt`Add to another machine` }] : []),
  ];

  // Match the xs control's height and padding: the composer strip has no min-height,
  // and its glass seam assumes that height even when this label is the only control.
  if (envLocked || (onEnvironmentChange === undefined && onAddToMachine === undefined)) {
    const lockedRow = (
      <span
        className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
        data-sandbox-status={effectiveSleepState ?? undefined}
      >
        <EnvironmentStatusGlyph
          isAuto={Boolean(autoEnvironmentLabel)}
          isSandbox={isSandbox}
          sleepState={effectiveSleepState}
          machine={activeEnvironment?.machine ?? "server"}
        />
        <ComposerContextLabel>{activeEnvironment?.label ?? gt`Run on`}</ComposerContextLabel>
        {statusSuffix ? (
          <span
            className={
              effectiveSleepState === "asleep"
                ? "shrink-0 text-warning-foreground"
                : effectiveSleepState === "deleted"
                  ? "shrink-0 text-error-foreground"
                  : "shrink-0 text-primary"
            }
          >
            · {statusSuffix}
          </span>
        ) : null}
      </span>
    );
    return <SharedTooltipTrigger render={lockedRow} label={tooltipBaseLabel} />;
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
            aria-label={gt`Run on`}
            data-composer-shortcut="composer.host"
            data-composer-context-control
          />
        }
        label={
          <>
            {tooltipBaseLabel}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        <EnvironmentStatusGlyph
          isAuto={Boolean(autoEnvironmentLabel)}
          isSandbox={isSandbox}
          sleepState={effectiveSleepState}
          machine={activeEnvironment?.machine ?? "server"}
        />
        <ComposerContextLabel>
          <SelectValue />
        </ComposerContextLabel>
        {statusSuffix ? (
          <span
            className={
              effectiveSleepState === "asleep"
                ? "shrink-0 text-warning-foreground"
                : effectiveSleepState === "deleted"
                  ? "shrink-0 text-error-foreground"
                  : "shrink-0 text-primary"
            }
          >
            · {statusSuffix}
          </span>
        ) : null}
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
                {autoEnvironmentLabel ?? gt`Auto balance`}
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
