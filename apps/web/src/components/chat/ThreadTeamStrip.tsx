import { DriverTimer } from "./DriverTimer";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_TURNS_MAX_STEPS,
  UNLIMITED_TURNS,
  MAX_TEAM_MEMBERS,
  type OrchestrationV2TeamMode,
  type OrchestrationV2TeamPeerBinding,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { createModelSelection } from "@t3tools/shared/model";
import {
  resolveTeamRoster,
  teamModelKey,
  type ResolvedTeamMember,
  type TeamMemberStatus,
} from "@t3tools/client-runtime/state/team-roster";
import { useGT } from "gt-react";
import {
  ArrowLeftRightIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  PlusIcon,
  RepeatIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { memo, useState } from "react";
import { cn } from "~/lib/utils";
import type { AppModelOption } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import {
  TURN_LIMIT_PRESETS,
  resolveModelPickerSelectedModel,
  shouldOfferModelPickerSetup,
} from "./ModelPickerContent";
import {
  type ModelEsque,
  getDisplayModelName,
  getTriggerDisplayModelName,
} from "./providerIconUtils";

function statusDotClass(status: TeamMemberStatus): string {
  switch (status) {
    case "running":
    case "pending":
      return "bg-primary animate-pulse";
    case "waiting":
      return "bg-warning animate-pulse";
    case "completed":
      return "bg-success";
    case "failed":
      return "bg-destructive";
    case "stopped":
    case "idle":
      return "bg-muted-foreground/45";
  }
}

function statusLabel(status: TeamMemberStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "running":
      return gt`Working`;
    case "pending":
      return gt`Starting`;
    case "waiting":
      return gt`Needs input`;
    case "completed":
      return gt`Done`;
    case "failed":
      return gt`Failed`;
    case "stopped":
      return gt`Stopped`;
    case "idle":
      return gt`Ready`;
  }
}

export const ThreadTeamStrip = memo(function ThreadTeamStrip(props: {
  readonly teamMembers: ReadonlyArray<ModelSelection> | undefined;
  readonly teamMode?: OrchestrationV2TeamMode;
  readonly teamMaxTurns?: number;
  readonly teamDriverMinutes?: number;
  readonly teamPeers: ReadonlyArray<OrchestrationV2TeamPeerBinding> | undefined;
  readonly threadShellsById?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly modelOptionsFor?: (entry: ProviderInstanceEntry) => readonly AppModelOption[];
  readonly onAddMember?: (member: ModelSelection) => void;
  readonly onRemoveMember?: (member: ModelSelection) => void;
  readonly onPromoteDriver?: (member: ModelSelection) => void;
  readonly onSwapDriver?: () => void;
  readonly onTeamModeChange?: (mode: OrchestrationV2TeamMode) => void;
  readonly onTeamMaxTurnsChange?: (maxTurns: number) => void;
  readonly onTeamDriverMinutesChange?: (driverMinutes: number) => void;
  readonly supportsTurns?: boolean;
  readonly onClearTeam?: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [addOpen, setAddOpen] = useState(false);

  const roster = resolveTeamRoster({
    teamMembers: props.teamMembers,
    ...(props.teamMode !== undefined ? { teamMode: props.teamMode } : {}),
    teamPeers: props.teamPeers,
    ...(props.threadShellsById ? { threadShellsById: props.threadShellsById } : {}),
  });
  if (roster === null) return null;

  const isTurns = roster.mode === "turns";
  const maxTurns = props.teamMaxTurns ?? DEFAULT_TURNS_MAX_STEPS;
  const activeKeys = new Set<string>(roster.members.map((member) => member.key));
  const canAddMore = roster.members.length < MAX_TEAM_MEMBERS;

  const addableModels =
    props.onAddMember && canAddMore
      ? props.instanceEntries.filter(isProviderInstancePickerReady).flatMap((entry) => {
          const options: readonly ModelEsque[] = props.modelOptionsFor?.(entry) ?? entry.models;
          if (shouldOfferModelPickerSetup(entry, options)) return [];
          return options
            .filter(
              (model) =>
                !model.isUnavailable &&
                !activeKeys.has(teamModelKey({ instanceId: entry.instanceId, model: model.slug })),
            )
            .map((model) => ({
              entry,
              slug: model.slug,
              name: getDisplayModelName(model),
              key: `${entry.instanceId}:${model.slug}`,
            }));
        })
      : [];

  const describeSelection = (selection: ModelSelection) => {
    const entry = props.instanceEntries.find(
      (candidate) => candidate.instanceId === selection.instanceId,
    );
    const resolved = resolveModelPickerSelectedModel({
      driverKind: entry?.driverKind,
      model: selection.model,
      options: entry?.models ?? [],
    });
    return {
      entry,
      label: resolved ? getTriggerDisplayModelName(resolved, entry?.driverKind) : selection.model,
    };
  };

  const handleMemberClick = (member: ResolvedTeamMember) => {
    if (member.childThreadId !== null) {
      props.onOpenThread(member.childThreadId);
      return;
    }
    setExpanded((value) => !value);
  };

  return (
    <div
      data-thread-team-strip="true"
      data-thread-team-mode={roster.mode}
      className="mb-1.5 rounded-xl border border-border/70 bg-background/85 px-2.5 py-1.5 text-xs shadow-xs backdrop-blur-sm"
    >
      <div className="flex items-center gap-1.5">
        <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground">
          {isTurns ? (
            <RepeatIcon className="size-3 text-primary" />
          ) : (
            <UsersIcon className="size-3 text-primary" />
          )}
          <span className="hidden sm:inline">
            {!isTurns
              ? gt`Team`
              : maxTurns === UNLIMITED_TURNS
                ? gt`Turns · unlimited`
                : gt`Turns · max ${{ count: maxTurns }}`}
          </span>
        </span>

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {roster.members.map((member) => {
            const info = describeSelection(member.selection);
            const label = info.label;
            const statusText = statusLabel(member.status, gt);
            const roleLabel =
              member.role === "driver"
                ? gt`Driver`
                : member.role === "reviewer"
                  ? gt`Reviewer`
                  : null;
            const tooltipText =
              member.childThreadId !== null
                ? roleLabel
                  ? gt`${{ model: label }} (${{ role: roleLabel }}) · ${{ status: statusText }}: click to inspect thread`
                  : gt`${{ model: label }} · ${{ status: statusText }}: click to inspect thread`
                : roleLabel
                  ? gt`${{ model: label }} (${{ role: roleLabel }}) · ${{ status: statusText }}`
                  : gt`${{ model: label }} · ${{ status: statusText }}`;
            return (
              <Tooltip key={member.key}>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      data-team-member-status={member.status}
                      data-team-member-role={member.role}
                      onClick={() => handleMemberClick(member)}
                      className="max-w-52"
                    >
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          statusDotClass(member.status),
                        )}
                        aria-hidden="true"
                      />
                      {info.entry ? (
                        <ProviderInstanceIcon
                          driverKind={info.entry.driverKind}
                          displayName={info.entry.displayName}
                          accentColor={info.entry.accentColor}
                          acpRegistryAgentId={info.entry.acpRegistryAgentId}
                          acpRegistryIconUrl={info.entry.acpRegistryIconUrl}
                          className="size-3 shrink-0"
                          iconClassName="size-3"
                        />
                      ) : null}
                      <span className="truncate">{label}</span>
                      {roleLabel ? (
                        <span
                          className={cn(
                            "shrink-0 rounded px-1 py-px text-3xs font-semibold uppercase tracking-wide",
                            member.role === "driver"
                              ? "bg-primary/15 text-primary"
                              : "bg-muted text-muted-foreground",
                          )}
                        >
                          {roleLabel}
                        </span>
                      ) : null}
                    </Button>
                  }
                />
                <TooltipPopup>{tooltipText}</TooltipPopup>
              </Tooltip>
            );
          })}
        </div>

        {isTurns && props.onSwapDriver ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-micro"
                  type="button"
                  onClick={props.onSwapDriver}
                  aria-label={gt`Swap driver and reviewer`}
                >
                  <ArrowLeftRightIcon className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup>{gt`Swap driver and reviewer`}</TooltipPopup>
          </Tooltip>
        ) : null}

        {props.onAddMember && addableModels.length > 0 ? (
          <Popover open={addOpen} onOpenChange={setAddOpen}>
            <PopoverTrigger
              render={
                <Button variant="ghost" size="icon-micro" type="button" aria-label={gt`Add peer`}>
                  <PlusIcon className="size-3.5" />
                </Button>
              }
            />
            <PopoverPopup align="end" side="top" className="w-60">
              <div className="px-2 py-1 text-2xs font-medium text-muted-foreground">
                {gt`Add peer`}
              </div>
              <div className="max-h-56 overflow-y-auto">
                {addableModels.map((candidate) => (
                  <Button
                    variant="ghost"
                    size="xs"
                    key={candidate.key}
                    type="button"
                    onClick={() => {
                      props.onAddMember?.(
                        createModelSelection(candidate.entry.instanceId, candidate.slug),
                      );
                      setAddOpen(false);
                    }}
                    className="w-full justify-start"
                  >
                    <ProviderInstanceIcon
                      driverKind={candidate.entry.driverKind}
                      displayName={candidate.entry.displayName}
                      accentColor={candidate.entry.accentColor}
                      acpRegistryAgentId={candidate.entry.acpRegistryAgentId}
                      acpRegistryIconUrl={candidate.entry.acpRegistryIconUrl}
                      className="size-3.5 shrink-0"
                      iconClassName="size-3.5"
                    />
                    <span className="min-w-0 flex-1 truncate">{candidate.name}</span>
                  </Button>
                ))}
              </div>
            </PopoverPopup>
          </Popover>
        ) : null}

        <Button
          variant="ghost"
          size="icon-micro"
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse team details` : gt`Expand team details`}
        >
          <ChevronDownIcon
            className={cn("size-3.5 transition-transform", expanded && "rotate-180")}
          />
        </Button>
      </div>

      {expanded ? (
        <div className="mt-1.5 space-y-1.5 border-t border-border/60 pt-1.5">
          {props.onTeamModeChange && props.supportsTurns ? (
            <div className="flex flex-wrap items-center justify-between gap-2 px-1">
              <div
                role="group"
                aria-label={gt`Room mode`}
                className="inline-flex items-center rounded-md border border-border/80 bg-muted/70 p-0.5 text-2xs"
              >
                <Toggle
                  variant="segmented"
                  size="segmented"
                  type="button"
                  pressed={!isTurns}
                  onClick={() => props.onTeamModeChange?.("team")}
                >
                  <UsersIcon className="size-3" />
                  {gt`Team`}
                </Toggle>
                <Toggle
                  variant="segmented"
                  size="segmented"
                  type="button"
                  pressed={isTurns}
                  onClick={() => props.onTeamModeChange?.("turns")}
                >
                  <RepeatIcon className="size-3" />
                  {gt`Turns`}
                </Toggle>
              </div>
              {isTurns && (props.onTeamMaxTurnsChange || props.onTeamDriverMinutesChange) ? (
                <div className="flex max-w-full flex-col items-start gap-1">
                  {props.onTeamMaxTurnsChange ? (
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-2xs text-muted-foreground">{gt`Max turns`}</span>
                      <div
                        role="group"
                        aria-label={gt`Maximum turns`}
                        className="inline-flex items-center rounded-md border border-border/80 bg-muted/70 p-0.5 text-2xs"
                      >
                        {TURN_LIMIT_PRESETS.map((preset) => (
                          <Toggle
                            key={preset}
                            variant="segmented"
                            size="segmented"
                            type="button"
                            pressed={maxTurns === preset}
                            onClick={() => props.onTeamMaxTurnsChange?.(preset)}
                          >
                            {preset === UNLIMITED_TURNS ? gt`Unlimited` : preset}
                          </Toggle>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {props.onTeamDriverMinutesChange ? (
                    <DriverTimer
                      minutes={props.teamDriverMinutes ?? 0}
                      onChange={props.onTeamDriverMinutesChange}
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-1">
            {roster.members.map((member) => {
              const info = describeSelection(member.selection);
              const label = info.label;
              const statusText = statusLabel(member.status, gt);
              const roleLabel =
                member.role === "driver"
                  ? gt`Driver`
                  : member.role === "reviewer"
                    ? gt`Reviewer`
                    : null;
              return (
                <div
                  key={member.key}
                  className="flex items-center justify-between gap-2 rounded-md px-1 py-0.5 hover:bg-muted/40"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        statusDotClass(member.status),
                      )}
                      aria-hidden="true"
                    />
                    {info.entry ? (
                      <ProviderInstanceIcon
                        driverKind={info.entry.driverKind}
                        displayName={info.entry.displayName}
                        accentColor={info.entry.accentColor}
                        acpRegistryAgentId={info.entry.acpRegistryAgentId}
                        acpRegistryIconUrl={info.entry.acpRegistryIconUrl}
                        className="size-3.5 shrink-0"
                        iconClassName="size-3.5"
                      />
                    ) : null}
                    <span className="truncate font-medium text-foreground">{label}</span>
                    {roleLabel ? (
                      <span
                        className={cn(
                          "shrink-0 rounded px-1 py-px text-3xs font-semibold uppercase tracking-wide",
                          member.role === "driver"
                            ? "bg-primary/15 text-primary"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {roleLabel}
                      </span>
                    ) : null}
                    <span className="shrink-0 text-2xs text-muted-foreground">{statusText}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {member.role === "reviewer" && props.onPromoteDriver ? (
                      <Button
                        variant="ghost"
                        size="xs"
                        type="button"
                        onClick={() => props.onPromoteDriver?.(member.selection)}
                      >
                        <ArrowLeftRightIcon className="size-3" />
                        {gt`Make driver`}
                      </Button>
                    ) : null}
                    {member.childThreadId !== null ? (
                      <Button
                        variant="ghost"
                        size="xs"
                        type="button"
                        onClick={() => props.onOpenThread(member.childThreadId!)}
                      >
                        <ExternalLinkIcon className="size-3" />
                        {gt`Inspect`}
                      </Button>
                    ) : null}
                    {props.onRemoveMember ? (
                      <Button
                        variant="ghost"
                        size="icon-micro"
                        type="button"
                        onClick={() => props.onRemoveMember?.(member.selection)}
                        aria-label={gt`Remove ${{ model: label }} from team`}
                      >
                        <XIcon className="size-3" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          {props.onClearTeam ? (
            <div className="flex justify-end pt-0.5">
              <Button variant="ghost" size="xs" type="button" onClick={props.onClearTeam}>
                {gt`Clear team`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
