import type { ProviderDriverKind } from "@t3tools/contracts";

import { FolderGit2Icon, FolderIcon, GitBranchIcon } from "lucide-react";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import { ProjectLabel } from "./ProjectLabel";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { cn } from "~/lib/utils";
import { isSensitiveBranchName } from "~/privacy/privacyMode";

import { MiddleTruncate } from "./ui/middle-truncate";
import { useUiTranslation } from "../hooks/useUiTranslation";

export type ThreadCommandSubtitleVariant =
  | "favicon-workspace-harness"
  | "favicon-workspace"
  | "favicon-branch-harness";

const THREAD_COMMAND_SUBTITLE_VARIANT: ThreadCommandSubtitleVariant = "favicon-workspace-harness";

export const COMMAND_PALETTE_META_ICON_CLASS = "size-3 shrink-0 text-muted-foreground/70";

export function CommandPaletteMetaDot() {
  return <span className="shrink-0 text-muted-foreground/50">·</span>;
}

function WorkspaceIcon(props: { variant: ThreadCommandSubtitleVariant; isWorktree: boolean }) {
  if (props.isWorktree) {
    return <FolderGit2Icon className={COMMAND_PALETTE_META_ICON_CLASS} aria-hidden />;
  }
  if (props.variant === "favicon-branch-harness") {
    return <GitBranchIcon className={COMMAND_PALETTE_META_ICON_CLASS} aria-hidden />;
  }
  return <FolderIcon className={COMMAND_PALETTE_META_ICON_CLASS} aria-hidden />;
}

export function ThreadCommandSubtitle(props: {
  project: ProjectFaviconProject | null;
  projectTitle: string | null;
  environmentLabel?: string | null;
  branch: string | null;
  worktreePath: string | null;
  isCurrent: boolean;
  driverKind?: ProviderDriverKind | null;
  providerDisplayName?: string | null;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  variant?: ThreadCommandSubtitleVariant;
  className?: string;
}) {
  const t = useUiTranslation();
  const variant = props.variant ?? THREAD_COMMAND_SUBTITLE_VARIANT;
  const isWorktree = props.worktreePath != null && props.worktreePath.trim().length > 0;
  const showHarness =
    variant !== "favicon-workspace" && props.driverKind != null && props.providerDisplayName;

  const projectLabel = props.projectTitle?.trim() || null;
  const environmentLabel = props.environmentLabel?.trim() || null;
  const branchLabel = props.branch?.trim() || null;

  if (!projectLabel && !environmentLabel && !branchLabel && !props.isCurrent && !showHarness) {
    return null;
  }

  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground/70",
        props.className,
      )}
    >
      {projectLabel || environmentLabel ? (
        <span className="inline-flex min-w-0 items-center gap-1">
          {projectLabel && props.project ? (
            <ProjectFavicon project={props.project} className="size-3 shrink-0" />
          ) : null}
          {projectLabel ? (
            <ProjectLabel name={projectLabel} project={props.project ?? undefined} />
          ) : null}
          {projectLabel && environmentLabel ? <CommandPaletteMetaDot /> : null}
          {environmentLabel ? (
            <span data-privacy="project" className="shrink-0">
              {environmentLabel}
            </span>
          ) : null}
        </span>
      ) : null}

      {branchLabel ? (
        <>
          {projectLabel || environmentLabel ? <CommandPaletteMetaDot /> : null}
          <span className="inline-flex min-w-0 items-center gap-1">
            <WorkspaceIcon variant={variant} isWorktree={isWorktree} />
            <MiddleTruncate
              data-privacy={isSensitiveBranchName(branchLabel) ? "title" : undefined}
              value={branchLabel}
            />
          </span>
        </>
      ) : null}

      {showHarness && props.driverKind ? (
        <>
          {projectLabel || environmentLabel || branchLabel ? <CommandPaletteMetaDot /> : null}
          <ProviderInstanceIcon
            driverKind={props.driverKind}
            displayName={props.providerDisplayName ?? props.driverKind}
            acpRegistryAgentId={props.acpRegistryAgentId}
            acpRegistryIconUrl={props.acpRegistryIconUrl}
            iconClassName="size-3 shrink-0 opacity-70"
          />
        </>
      ) : null}

      {props.isCurrent ? (
        <>
          {projectLabel || environmentLabel || branchLabel || showHarness ? (
            <CommandPaletteMetaDot />
          ) : null}
          <span className="shrink-0">{t("Current thread")}</span>
        </>
      ) : null}
    </span>
  );
}
