import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DispatchPairThreadRole } from "@t3tools/client-runtime/state/dispatch-pair";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { DispatchPair, EnvironmentId, KeybindingCommand, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  CircleStopIcon,
  ClockAlertIcon,
  EyeIcon,
  HardHatIcon,
  SignpostIcon,
  type LucideIcon,
} from "lucide-react";

import { effectiveShortcutsForCommand, formatShortcutKeyParts } from "~/keybindings";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../../ui/button";
import { Kbd, KbdGroup } from "../../ui/kbd";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { usePairRoleLabel, usePairSeatStatusLabel } from "./pairCopy";
import { pairSeatViews, type PairSeatStatusKind, type PairSeatThreadState } from "./pairView.logic";

const ROLE_ICONS: Record<DispatchPairThreadRole, LucideIcon | null> = {
  planner: null,
  driver: HardHatIcon,
  supervisor: EyeIcon,
};

// The sidebar's seat rows use the same tokens, so a seat reads the same in both places.
const SEAT_MARKERS: Record<
  PairSeatStatusKind,
  { readonly icon: LucideIcon; readonly className: string } | null
> = {
  starting: { icon: CircleDashedIcon, className: "text-muted-foreground" },
  working: { icon: CircleDashedIcon, className: "text-info-foreground" },
  idle: null,
  decision: { icon: SignpostIcon, className: "text-warning-foreground" },
  paused: { icon: CircleDotDashedIcon, className: "text-muted-foreground" },
  late: { icon: ClockAlertIcon, className: "text-warning-foreground" },
  stuck: { icon: CircleAlertIcon, className: "text-warning-foreground" },
  failed: { icon: CircleAlertIcon, className: "text-error-foreground" },
  stopped: { icon: CircleStopIcon, className: "text-muted-foreground" },
  done: { icon: CircleCheckIcon, className: "text-success-foreground" },
};

/** The folded trigger marks another seat in the first of these states it is in. */
const FOLDED_MARKER_ORDER: ReadonlyArray<PairSeatStatusKind> = [
  "failed",
  "stuck",
  "decision",
  "late",
  "paused",
  "stopped",
  "starting",
  "done",
];

interface SwitcherSeat {
  readonly role: DispatchPairThreadRole;
  readonly threadId: ThreadId | null;
  readonly status: PairSeatStatusKind | null;
}

function seatThreadState(shell: EnvironmentThreadShell | null): PairSeatThreadState | null {
  if (shell === null) return null;
  return {
    running: threadRuntimeIsActive(shell.runtime),
    runStartedAt: null,
    errored: shell.runtime?.status === "failed",
    errorMessage: shell.runtime?.lastError ?? null,
  };
}

function useSeatShortcutParts(command: KeybindingCommand): readonly string[] | null {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = effectiveShortcutsForCommand(keybindings, command)[0];
  return shortcut === undefined ? null : formatShortcutKeyParts(shortcut);
}

function SwitcherShortcut(props: {
  previous: readonly string[] | null;
  next: readonly string[] | null;
}) {
  const { previous, next } = props;
  // A shortcut names each modifier at most once, so a part is unique within its list.
  const keys = (parts: readonly string[]) => parts.map((part) => <Kbd key={part}>{part}</Kbd>);
  const slash = <span className="text-muted-foreground">/</span>;
  if (previous !== null && next !== null) {
    const modifiers = previous.slice(0, -1);
    if (modifiers.join("+") === next.slice(0, -1).join("+")) {
      return (
        <KbdGroup>
          {keys(modifiers)}
          <Kbd>{previous.at(-1)}</Kbd>
          {slash}
          <Kbd>{next.at(-1)}</Kbd>
        </KbdGroup>
      );
    }
    return (
      <KbdGroup>
        {keys(previous)}
        {slash}
        {keys(next)}
      </KbdGroup>
    );
  }
  const only = previous ?? next;
  return only === null ? null : <KbdGroup>{keys(only)}</KbdGroup>;
}

function SeatMarker(props: { status: PairSeatStatusKind | null; className?: string }) {
  const marker = props.status === null ? null : SEAT_MARKERS[props.status];
  if (marker === null) return null;
  const Icon = marker.icon;
  return <Icon aria-hidden className={cn("size-3.5", marker.className, props.className)} />;
}

/**
 * Plan / Driver / Supervisor for a thread in a dispatch pair. It folds by the width of the
 * nearest `@container/thread-header`: markers go first, then icons, then it becomes a menu.
 */
export function PairSeatSwitcher(props: {
  environmentId: EnvironmentId;
  pair: DispatchPair;
  currentThreadId: ThreadId;
  onOpenThread: (threadId: ThreadId) => void;
  className?: string | undefined;
}) {
  const { environmentId, pair, currentThreadId, onOpenThread } = props;
  const gt = useGT();
  const roleLabel = usePairRoleLabel();
  const statusLabel = usePairSeatStatusLabel();
  const driverThreadId = pair.seats.find((seat) => seat.role === "driver")?.threadId ?? null;
  const supervisorThreadId =
    pair.seats.find((seat) => seat.role === "supervisor")?.threadId ?? null;
  const driverShell = useQuietThreadShell(
    driverThreadId === null ? null : scopeThreadRef(environmentId, driverThreadId),
  );
  const supervisorShell = useQuietThreadShell(
    supervisorThreadId === null ? null : scopeThreadRef(environmentId, supervisorThreadId),
  );
  const [driverView, supervisorView] = pairSeatViews(pair, {
    driver: seatThreadState(driverShell),
    supervisor: seatThreadState(supervisorShell),
  });
  const seats: ReadonlyArray<SwitcherSeat> = [
    { role: "planner", threadId: pair.parentThreadId, status: null },
    { role: "driver", threadId: driverView.threadId, status: driverView.status },
    { role: "supervisor", threadId: supervisorView.threadId, status: supervisorView.status },
  ];
  const current = seats.find((seat) => seat.threadId === currentThreadId) ?? null;
  const previousShortcut = useSeatShortcutParts("seat.previous");
  const nextShortcut = useSeatShortcutParts("seat.next");
  const hasShortcut = previousShortcut !== null || nextShortcut !== null;
  if (current === null) return null;

  const openSeat = (role: string | undefined) => {
    const threadId = seats.find((seat) => seat.role === role)?.threadId ?? null;
    if (threadId !== null && threadId !== currentThreadId) onOpenThread(threadId);
  };
  const seatWords = (seat: SwitcherSeat) =>
    seat.status === null || SEAT_MARKERS[seat.status] === null
      ? roleLabel(seat.role)
      : gt("{seat} · {status}", { seat: roleLabel(seat.role), status: statusLabel(seat.status) });
  const shortcut = <SwitcherShortcut previous={previousShortcut} next={nextShortcut} />;
  const CurrentIcon = ROLE_ICONS[current.role];
  const flagged = FOLDED_MARKER_ORDER.flatMap((status) =>
    seats.filter((seat) => seat !== current && seat.status === status),
  )[0];

  return (
    <div className={cn("flex shrink-0 items-center", props.className)}>
      <div className="hidden @md/thread-header:block">
        <ToggleGroup
          aria-label={gt("Seat")}
          size="sm"
          value={[current.role]}
          onValueChange={(next) => openSeat(next[0])}
        >
          {seats.map((seat) => {
            const RoleIcon = ROLE_ICONS[seat.role];
            return (
              <SharedTooltipTrigger
                key={seat.role}
                render={
                  <Toggle
                    value={seat.role}
                    disabled={seat.threadId === null}
                    aria-label={seatWords(seat)}
                  />
                }
                label={
                  <span className="flex flex-col gap-1">
                    <span>{seatWords(seat)}</span>
                    {hasShortcut ? (
                      <span className="flex items-center gap-2">
                        {gt("Switch seat")}
                        {shortcut}
                      </span>
                    ) : null}
                  </span>
                }
              >
                {RoleIcon === null ? null : (
                  <RoleIcon aria-hidden className="hidden @lg/thread-header:block" />
                )}
                {roleLabel(seat.role)}
                <SeatMarker status={seat.status} className="hidden @xl/thread-header:block" />
              </SharedTooltipTrigger>
            );
          })}
        </ToggleGroup>
      </div>
      <div className="@md/thread-header:hidden">
        <Menu>
          <MenuTrigger
            aria-label={
              flagged === undefined
                ? gt("Seat: {seat}", { seat: roleLabel(current.role) })
                : gt("Seat: {seat} · {flagged}", {
                    seat: roleLabel(current.role),
                    flagged: seatWords(flagged),
                  })
            }
            render={<Button variant="ghost" size="sm" />}
          >
            {CurrentIcon === null ? null : <CurrentIcon aria-hidden />}
            {roleLabel(current.role)}
            <SeatMarker status={flagged?.status ?? null} />
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuRadioGroup value={current.role} onValueChange={(role: string) => openSeat(role)}>
              {seats.map((seat) => {
                const RoleIcon = ROLE_ICONS[seat.role];
                return (
                  <MenuRadioItem
                    key={seat.role}
                    value={seat.role}
                    disabled={seat.threadId === null}
                    aria-label={seatWords(seat)}
                  >
                    <span className="flex items-center gap-2">
                      {RoleIcon === null ? (
                        <span aria-hidden className="size-4 shrink-0" />
                      ) : (
                        <RoleIcon aria-hidden className="text-muted-foreground" />
                      )}
                      {roleLabel(seat.role)}
                      <SeatMarker status={seat.status} />
                    </span>
                  </MenuRadioItem>
                );
              })}
            </MenuRadioGroup>
            {hasShortcut ? (
              <>
                <MenuSeparator />
                <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
                  {gt("Switch seat")}
                  {shortcut}
                </div>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}
