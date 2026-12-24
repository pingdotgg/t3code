import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { BoxIcon, CheckIcon, MonitorUpIcon, XIcon } from "lucide-react";
import { type MouseEventHandler, type ReactNode, useState } from "react";

import type { SandboxSleepState } from "../../state/sandbox.logic";
import {
  isThreadMoveBusy,
  type ActiveThreadMoveTargets,
  type ThreadMoveState,
  type ThreadMoveTargetEnvironment,
} from "../../state/threadMove.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { ComposerControl } from "./ComposerControl";
import { ThreadDetailsControl } from "./ThreadDetailsControl";

export interface ActiveThreadMoveMenuProps {
  readonly moveState: ThreadMoveState;
  readonly targets: ActiveThreadMoveTargets;
  readonly onMoveToNewSandbox: (hostEnvironmentId: EnvironmentId, profile?: string) => void;
  readonly onMoveToEnvironment: (target: ThreadMoveTargetEnvironment) => void;
  readonly onContinueElsewhere: () => void;
  readonly onCancelMove: () => void;
}

interface ThreadMoveDeviceMenuProps {
  readonly displayMode: "panel" | "toolbar";
  readonly ariaLabel?: string | undefined;
  readonly onContextMenu?: MouseEventHandler<HTMLElement> | undefined;
  readonly moveMenu: ActiveThreadMoveMenuProps;
  readonly triggerContent?: ReactNode;
  readonly fallbackLabel?: string | undefined;
  readonly fallbackMachine?: EnvironmentMachineKind | undefined;
  readonly isSandbox?: boolean | undefined;
  readonly sandboxSleepState?: SandboxSleepState | null | undefined;
}

export function ThreadMoveDeviceMenu({
  displayMode,
  ariaLabel,
  onContextMenu,
  moveMenu,
  triggerContent,
  fallbackLabel,
  fallbackMachine = "laptop",
  isSandbox = false,
  sandboxSleepState = null,
}: ThreadMoveDeviceMenuProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const isPanel = displayMode === "panel";
  const { moveState, targets } = moveMenu;
  const busy = isThreadMoveBusy(moveState);

  const hasMoveDestinations = targets.newSandbox !== null || targets.environments.length > 0;

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={isPanel ? <ThreadDetailsControl part="select" /> : <ComposerControl size="xs" />}
        className={isPanel ? undefined : "min-w-0 max-w-[48%] flex-initial justify-start"}
        aria-label={ariaLabel}
        onContextMenu={onContextMenu}
        onMouseDownCapture={
          isPanel
            ? (event) => {
                if (event.button !== 0 || event.ctrlKey) event.stopPropagation();
              }
            : undefined
        }
        data-composer-context-control
        data-thread-move-device-trigger
      >
        {triggerContent !== undefined ? (
          <>
            {triggerContent}
            {busy ? <Spinner size="xs" aria-hidden="true" /> : null}
          </>
        ) : (
          <>
            {busy ? (
              <Spinner size="xs" aria-hidden="true" />
            ) : isSandbox ? (
              <BoxIcon className="size-3 shrink-0" />
            ) : (
              <EnvironmentMachineIcon kind={fallbackMachine} className="size-3 shrink-0" />
            )}
            <span className="min-w-0 truncate">{fallbackLabel ?? gt`This device`}</span>
            {sandboxSleepState === "asleep" ? (
              <span className="shrink-0 text-warning-foreground">· {gt`Asleep`}</span>
            ) : sandboxSleepState === "waking" ? (
              <span className="shrink-0 text-primary">· {gt`Waking…`}</span>
            ) : sandboxSleepState === "deleted" ? (
              <span className="shrink-0 text-error-foreground">· {gt`Deleted`}</span>
            ) : null}
          </>
        )}
      </MenuTrigger>
      <MenuPopup align={isPanel ? "end" : "start"} side={isPanel ? "bottom" : "top"}>
        {busy ? (
          <MenuGroup>
            <MenuGroupLabel>
              <T>Moving active chat</T>
            </MenuGroupLabel>
            <MenuItem disabled>
              <Spinner size="xs" aria-hidden="true" />
              <MenuItemLabel>
                {moveState.stageDetail ??
                  (moveState.targetLabel
                    ? gt`Moving to ${{ target: moveState.targetLabel }}…`
                    : gt`Moving thread…`)}
              </MenuItemLabel>
            </MenuItem>
            {moveState.canCancel ? (
              <MenuItem
                onClick={() => {
                  moveMenu.onCancelMove();
                  setOpen(false);
                }}
              >
                <XIcon />
                <MenuItemLabel>
                  <T>Cancel move</T>
                </MenuItemLabel>
              </MenuItem>
            ) : null}
          </MenuGroup>
        ) : (
          <>
            {hasMoveDestinations ? (
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Move active chat</T>
                </MenuGroupLabel>
                {targets.newSandbox ? (
                  targets.newSandbox.disabledReason !== null ? (
                    <MenuItem disabled>
                      <BoxIcon />
                      <div className="min-w-0 flex-1">
                        <div className="truncate">
                          <T>Move to new sandbox</T>
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {targets.newSandbox.disabledReason}
                        </div>
                      </div>
                    </MenuItem>
                  ) : targets.newSandbox.profiles.length > 1 ? (
                    <>
                      <MenuItem
                        onClick={() => {
                          moveMenu.onMoveToNewSandbox(
                            targets.newSandbox!.hostEnvironmentId,
                            targets.newSandbox!.defaultProfile ?? undefined,
                          );
                          setOpen(false);
                        }}
                      >
                        <BoxIcon />
                        <MenuItemLabel>
                          <T>Move to new sandbox</T>
                        </MenuItemLabel>
                        {targets.newSandbox.defaultProfile ? (
                          <MenuItemDetail>{targets.newSandbox.defaultProfile}</MenuItemDetail>
                        ) : null}
                      </MenuItem>
                      <MenuSub>
                        <MenuSubTrigger inset>
                          <MenuItemLabel>
                            <T>Choose sandbox profile</T>
                          </MenuItemLabel>
                        </MenuSubTrigger>
                        <MenuSubPopup>
                          {targets.newSandbox.profiles.map((profile) => (
                            <MenuItem
                              key={profile.name}
                              onClick={() => {
                                moveMenu.onMoveToNewSandbox(
                                  targets.newSandbox!.hostEnvironmentId,
                                  profile.name,
                                );
                                setOpen(false);
                              }}
                            >
                              {profile.name === targets.newSandbox!.defaultProfile ? (
                                <CheckIcon />
                              ) : (
                                <BoxIcon />
                              )}
                              <MenuItemLabel>{profile.name}</MenuItemLabel>
                            </MenuItem>
                          ))}
                        </MenuSubPopup>
                      </MenuSub>
                    </>
                  ) : (
                    <MenuItem
                      onClick={() => {
                        moveMenu.onMoveToNewSandbox(
                          targets.newSandbox!.hostEnvironmentId,
                          targets.newSandbox!.defaultProfile ?? undefined,
                        );
                        setOpen(false);
                      }}
                    >
                      <BoxIcon />
                      <MenuItemLabel>
                        <T>Move to new sandbox</T>
                      </MenuItemLabel>
                    </MenuItem>
                  )
                ) : null}
                {targets.environments.map((target) => {
                  const label = target.isLocal
                    ? gt`Move to Local`
                    : gt`Move to ${{ machine: target.label }}`;
                  if (target.disabledReason !== null) {
                    return (
                      <MenuItem key={target.environmentId} disabled>
                        <EnvironmentMachineIcon kind={target.machineKind} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate">{label}</div>
                          <div className="truncate text-xs text-muted-foreground">
                            {target.disabledReason}
                          </div>
                        </div>
                      </MenuItem>
                    );
                  }
                  return (
                    <MenuItem
                      key={target.environmentId}
                      onClick={() => {
                        moveMenu.onMoveToEnvironment(target);
                        setOpen(false);
                      }}
                    >
                      <EnvironmentMachineIcon kind={target.machineKind} />
                      <MenuItemLabel>{label}</MenuItemLabel>
                      {target.needsAddProject ? (
                        <MenuItemDetail>
                          <T>Add project…</T>
                        </MenuItemDetail>
                      ) : target.isLocal && target.label !== "Local" ? (
                        <MenuItemDetail>{target.label}</MenuItemDetail>
                      ) : null}
                    </MenuItem>
                  );
                })}
              </MenuGroup>
            ) : null}
            {targets.canContinueElsewhere ? (
              <>
                {hasMoveDestinations ? <MenuSeparator /> : null}
                <MenuItem
                  disabled={targets.sourceBlockedReason !== null}
                  onClick={() => {
                    moveMenu.onContinueElsewhere();
                    setOpen(false);
                  }}
                >
                  <MonitorUpIcon />
                  <MenuItemLabel>
                    <T>Continue on another machine…</T>
                  </MenuItemLabel>
                </MenuItem>
              </>
            ) : null}
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}
