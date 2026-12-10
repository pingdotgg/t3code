import { useAtomValue } from "@effect/atom-react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { DesktopLevel, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MonitorIcon, SquareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { m } from "../../i18n/messages";
import { residualProcessesWarningMessage } from "../../lib/codexCli.logic";
import { markEnvironmentStartingCodexCliSessionsClosed } from "../../state/codexCliSessions";
import { useCodexCliSessionsStore } from "../../state/codexCliSessionsStore";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";

const DESKTOP_LEVELS: ReadonlyArray<DesktopLevel> = ["read", "write", "execute", "full"];

export function ComposerDesktopControlChip(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly size?: "sm" | "xs";
  readonly hidden?: boolean;
}) {
  const { environmentId, threadId } = props;
  const size = props.size ?? "sm";
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);
  const pendingConfirmFullRef = useRef(false);

  const canSetLevel = useAtomValue(
    serverEnvironment.setDesktopPolicyLevel.permissionAtom(environmentId),
  );
  const canSetConsent = useAtomValue(
    serverEnvironment.setDesktopConsent.permissionAtom(environmentId),
  );
  const canReadPolicy = useAtomValue(
    serverEnvironment.getDesktopPolicy.permissionAtom(environmentId),
  );
  const canStopAll = useAtomValue(serverEnvironment.stopDesktopAll.permissionAtom(environmentId));
  const getPolicy = useAtomCommand(serverEnvironment.getDesktopPolicy, { reportFailure: false });
  const setPolicyLevel = useAtomCommand(serverEnvironment.setDesktopPolicyLevel, {
    reportFailure: false,
  });
  const setConsent = useAtomCommand(serverEnvironment.setDesktopConsent, {
    reportFailure: false,
  });
  const stopAll = useAtomCommand(serverEnvironment.stopDesktopAll, {
    reportFailure: false,
  });

  const [level, setLevel] = useState<DesktopLevel>("read");
  const [screenshotConsent, setScreenshotConsent] = useState(false);
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads this thread's desktop level and screenshot consent from the server RPC
  useEffect(() => {
    if (!canReadPolicy) return;
    let cancelled = false;
    void getPolicy({ environmentId, input: { threadId } }).then((result) => {
      if (cancelled || result._tag !== "Success") return;
      setLevel(result.value.level);
      setScreenshotConsent(result.value.screenshotConsent);
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, threadId, canReadPolicy, getPolicy]);

  const levelLabels: Record<DesktopLevel, string> = {
    read: gt`Read`,
    write: gt`Write`,
    execute: gt`Execute`,
    full: gt`Full`,
  };

  const levelDescriptions: Record<DesktopLevel, string> = {
    read: gt`Observe only without prompts; all actions ask.`,
    write: gt`Act inside allowlisted apps without prompts.`,
    execute: gt`Act and launch allowlisted apps without prompts.`,
    full: gt`Act on any app without prompts; safety floor still applies.`,
  };

  const applyLevel = async (nextLevel: DesktopLevel) => {
    if (!canSetLevel || busy) return;
    setBusy(true);
    const result = await setPolicyLevel({
      environmentId,
      input: { threadId, level: nextLevel },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not update desktop level`,
        description: formatEnvironmentQueryError(result.cause),
      });
      return;
    }
    setLevel(nextLevel);
  };

  const handleSelectLevel = (nextLevel: DesktopLevel) => {
    if (nextLevel === level) return;
    if (nextLevel === "full") {
      pendingConfirmFullRef.current = true;
      return;
    }
    void applyLevel(nextLevel);
  };

  const handleToggleScreenshots = async (granted: boolean) => {
    if (!canSetConsent || busy) return;
    setBusy(true);
    const result = await setConsent({
      environmentId,
      input: { threadId, scope: "screenshots", granted },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not update screenshot consent`,
        description: formatEnvironmentQueryError(result.cause),
      });
      return;
    }
    setScreenshotConsent(granted);
  };

  const handleStopAll = async () => {
    if (!canStopAll || busy) return;
    setBusy(true);
    const undoStartingClosed = markEnvironmentStartingCodexCliSessionsClosed(environmentId);
    const result = await stopAll({ environmentId, input: {} });
    setBusy(false);
    if (result._tag === "Failure") {
      undoStartingClosed();
      toastManager.add({
        type: "error",
        title: gt`Could not stop desktop control`,
        description: formatEnvironmentQueryError(result.cause),
      });
      return;
    }
    useCodexCliSessionsStore.getState().clearEnvironment(environmentId);
    const residualCount = result.value.residualPids?.length ?? 0;
    if (residualCount > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Desktop control stopped with remaining processes`,
        description: residualProcessesWarningMessage(residualCount, m),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Desktop control stopped`,
    });
  };

  const activeLabel = levelLabels[level];

  return (
    <>
      <Menu
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (nextOpen && canReadPolicy) {
            void getPolicy({ environmentId, input: { threadId } }).then((result) => {
              if (result._tag !== "Success") return;
              setLevel(result.value.level);
              setScreenshotConsent(result.value.screenshotConsent);
            });
          }
        }}
        onOpenChangeComplete={(isOpen) => {
          if (!isOpen && pendingConfirmFullRef.current) {
            pendingConfirmFullRef.current = false;
            setConfirmFullOpen(true);
          }
        }}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <ComposerControl
                    size={size}
                    className="ps-1.5"
                    data-desktop-control-chip="true"
                    aria-label={gt`Desktop control: ${{ level: activeLabel }}`}
                  />
                }
              />
            }
          >
            <ComposerControlIcon
              icon={MonitorIcon}
              size={size}
              {...(level !== "read" ? { className: "text-current" } : {})}
            />
            <span data-composer-control-label>{gt`Desktop: ${{ level: activeLabel }}`}</span>
          </TooltipTrigger>
          <TooltipPopup side="top">
            {gt`Desktop control: ${{ level: activeLabel }}. ${{ description: levelDescriptions[level] }}`}
          </TooltipPopup>
        </Tooltip>
        <MenuPopup align="start" {...composerFloatingLayerProps}>
          <div className="grid w-72 gap-2 px-2 py-1.5">
            <div className="font-medium text-muted-foreground text-xs">
              {gt`Desktop control level`}
            </div>
            <MenuPrimitive.RadioGroup
              aria-label={gt`Desktop control level`}
              value={level}
              onValueChange={(value: DesktopLevel) => handleSelectLevel(value)}
              className="flex rounded-lg bg-input/40 p-0.5"
            >
              {DESKTOP_LEVELS.map((candidate) => (
                <MenuPrimitive.RadioItem
                  key={candidate}
                  value={candidate}
                  disabled={!canSetLevel || busy}
                  label={levelLabels[candidate]}
                  aria-label={levelLabels[candidate]}
                  closeOnClick
                  className="flex h-6 flex-1 cursor-pointer items-center justify-center rounded-md px-1.5 text-xs text-muted-foreground outline-none data-disabled:cursor-not-allowed data-disabled:opacity-40 data-checked:bg-input/72 data-checked:text-foreground data-highlighted:text-foreground not-data-checked:data-highlighted:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  {levelLabels[candidate]}
                </MenuPrimitive.RadioItem>
              ))}
            </MenuPrimitive.RadioGroup>
            <p className="text-muted-foreground text-xs leading-4">{levelDescriptions[level]}</p>
            <MenuSeparator />
            <div className="flex items-center justify-between gap-2 py-0.5">
              <span className="text-xs text-foreground">{gt`Allow screenshots`}</span>
              <Switch
                checked={screenshotConsent}
                disabled={!canSetConsent || busy}
                aria-label={gt`Allow screenshots`}
                onCheckedChange={(checked) => void handleToggleScreenshots(Boolean(checked))}
              />
            </div>
            <MenuSeparator />
            <MenuItem
              variant="destructive"
              disabled={!canStopAll || busy}
              onClick={() => void handleStopAll()}
            >
              <SquareIcon />
              {gt`Stop desktop control`}
            </MenuItem>
          </div>
        </MenuPopup>
      </Menu>

      <AlertDialog open={confirmFullOpen} onOpenChange={setConfirmFullOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Enable Full desktop control?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`Full lets the agent interact with and launch applications in this thread without asking first. The always-confirm safety floor still asks for passwords, send/pay/install actions, destructive or OS shortcuts, clipboard reads, sensitive apps, and refuses shells or interpreters.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canSetLevel || busy}
              onClick={() => {
                setConfirmFullOpen(false);
                void applyLevel("full");
              }}
            >
              {gt`Enable Full`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
