import type {
  ModelSelection,
  OrchestrationV2TeamPeerBinding,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import {
  resolveTeamRoster,
  teamModelKey,
  type ResolvedTeamMember,
  type TeamMemberStatus,
} from "@t3tools/client-runtime/state/team-roster";
import { useGT } from "gt-react";
import { ChevronDownIcon, ExternalLinkIcon, PlusIcon, UsersIcon, XIcon } from "lucide-react";
import { memo, useState } from "react";
import { cn } from "~/lib/utils";
import type { AppModelOption } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { resolveModelPickerSelectedModel, shouldOfferModelPickerSetup } from "./ModelPickerContent";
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
  readonly teamPeers: ReadonlyArray<OrchestrationV2TeamPeerBinding> | undefined;
  readonly threadShellsById?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly modelOptionsFor?: (entry: ProviderInstanceEntry) => readonly AppModelOption[];
  readonly onAddMember?: (member: ModelSelection) => void;
  readonly onRemoveMember?: (member: ModelSelection) => void;
  readonly onClearTeam?: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [addOpen, setAddOpen] = useState(false);

  const roster = resolveTeamRoster({
    teamMembers: props.teamMembers,
    teamPeers: props.teamPeers,
    ...(props.threadShellsById ? { threadShellsById: props.threadShellsById } : {}),
  });
  if (roster === null) return null;

  const activeKeys = new Set<string>(roster.members.map((member) => member.key));

  const addableModels = props.onAddMember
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
      className="mb-1.5 rounded-xl border border-border/70 bg-background/85 px-2.5 py-1.5 text-xs shadow-xs backdrop-blur-sm"
    >
      <div className="flex items-center gap-1.5">
        <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground">
          <UsersIcon className="size-3 text-primary" />
          <span className="hidden sm:inline">{gt`Team`}</span>
        </span>

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {roster.members.map((member) => {
            const info = describeSelection(member.selection);
            const label = info.label;
            const statusText = statusLabel(member.status, gt);
            const tooltipText =
              member.childThreadId !== null
                ? gt`${{ model: label }} · ${{ status: statusText }}: click to inspect thread`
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
                      onClick={() => handleMemberClick(member)}
                      className="max-w-44"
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
                    </Button>
                  }
                />
                <TooltipPopup>{tooltipText}</TooltipPopup>
              </Tooltip>
            );
          })}
        </div>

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
        <div className="mt-1.5 space-y-1 border-t border-border/60 pt-1.5">
          {roster.members.map((member) => {
            const info = describeSelection(member.selection);
            const label = info.label;
            const statusText = statusLabel(member.status, gt);
            return (
              <div
                key={member.key}
                className="flex items-center justify-between gap-2 rounded-md px-1 py-0.5 hover:bg-muted/40"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span
                    className={cn("size-1.5 shrink-0 rounded-full", statusDotClass(member.status))}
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
                  <span className="shrink-0 text-2xs text-muted-foreground">{statusText}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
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
