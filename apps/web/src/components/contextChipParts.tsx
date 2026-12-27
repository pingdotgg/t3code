import { referenceDragProps } from "./chat/referenceDrag";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import { useGT } from "gt-react";
import { CircleDashedIcon, FilmIcon, ImageIcon, PaperclipIcon, RefreshCwIcon } from "lucide-react";
import { type ComponentProps, type CSSProperties, type MouseEvent, type ReactNode } from "react";

import { PULL_REQUEST_STATE_PRESENTATION } from "~/components/pullRequest/pullRequestIcons";
import type { PullRequestContextDisplayState } from "~/lib/composerContextRecords";
import { middleTruncateAttachmentName } from "./composerInlineChip";
import { PullRequestContextDetails } from "./PullRequestContextDetails";
import { ContextChip, ContextChipLabel, type ContextChipKind } from "./ContextChip";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import { PullRequestLinkPreview } from "./pullRequest/PullRequestLinkPreview";
import { usePullRequestPreviewTarget } from "~/lib/openPullRequestLink";
import { preloadPullRequestDetailPanel } from "./chat/rightPanelSurfacePreload";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export const PULL_REQUEST_CHIP_KINDS = {
  open: "pr-open",
  draft: "pr-draft",
  merged: "pr-merged",
  closed: "pr-closed",
  unknown: "pull-request",
} as const satisfies Record<PullRequestContextDisplayState | "unknown", ContextChipKind>;

export function ContextChipShell({
  icon,
  label,
  tooltip,
  ...props
}: Omit<ComponentProps<typeof ContextChip>, "className" | "render"> & {
  icon: ReactNode;
  label: string;
  tooltip?: ReactNode;
}) {
  const chip = (
    <ContextChip
      data-context-unresolved={props.state === "unresolved" ? "true" : undefined}
      tabIndex={tooltip ? 0 : undefined}
      {...props}
    >
      {icon}
      <ContextChipLabel>{label}</ContextChipLabel>
    </ContextChip>
  );
  if (!tooltip) return chip;
  return <SharedTooltipTrigger render={chip} label={tooltip} className="whitespace-pre-wrap" />;
}

export function ContextChipPopover(props: {
  kind: ContextChipKind;
  icon: ReactNode;
  label: string;
  copyMarkdown?: string | undefined;
  accessibleLabel: string;
  /** Overrides the kind's accent color. */
  accent?: string | undefined;
  onPreload?: (() => void) | undefined;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <ContextChip
            kind={props.kind}
            style={
              props.accent
                ? ({ "--context-chip-accent": props.accent } as CSSProperties)
                : undefined
            }
            render={<button type="button" />}
            aria-label={gt`${{ label: props.accessibleLabel }}. Show details`}
            data-markdown-copy={props.copyMarkdown}
            onPointerEnter={props.onPreload}
            onFocus={props.onPreload}
          />
        }
      >
        {props.icon}
        <ContextChipLabel>{props.label}</ContextChipLabel>
      </PopoverTrigger>
      <PopoverPopup side="top" width="lg" padding="compact">
        <PopoverTitle className="sr-only">{props.accessibleLabel}</PopoverTitle>
        {props.children}
      </PopoverPopup>
    </Popover>
  );
}

export function PullRequestChip(props: {
  metadata: PullRequestContextMetadata;
  environmentId: EnvironmentId | null;
  projectId: ProjectId | undefined;
  label: string;
  kindLabel: string;
  kind: ContextChipKind;
  copyMarkdown?: string;
  onOpen: (event: MouseEvent<HTMLElement>, url: string) => void;
}) {
  const gt = useGT();
  const previewTarget = usePullRequestPreviewTarget(
    props.environmentId,
    props.metadata.url,
    props.projectId,
  );
  const displayState =
    props.metadata.state === "open" && props.metadata.isDraft ? "draft" : props.metadata.state;
  const StateIcon = PULL_REQUEST_STATE_PRESENTATION[displayState].Icon;
  const button = (
    <ContextChip
      kind={props.kind}
      render={<button type="button" />}
      aria-label={gt`Open ${{ kind: props.kindLabel }} ${{ label: props.label }}: ${{ title: props.metadata.title }}`}
      data-markdown-copy={props.copyMarkdown}
      onPointerEnter={preloadPullRequestDetailPanel}
      onFocus={preloadPullRequestDetailPanel}
      onClick={(event) => props.onOpen(event, props.metadata.url)}
      onAuxClick={(event) => props.onOpen(event, props.metadata.url)}
      // In the composer the chip is text being edited, which the editor drags itself.
      {...(props.copyMarkdown === undefined
        ? {}
        : referenceDragProps({ type: "pull-request", pullRequest: props.metadata }))}
    >
      <StateIcon />
      <ContextChipLabel>{props.label}</ContextChipLabel>
    </ContextChip>
  );
  if (previewTarget !== null) {
    return (
      <PullRequestLinkPreview
        link={button}
        originalUrl={props.metadata.url}
        target={previewTarget}
        confirmBeforeOpen={false}
        fallback={<PullRequestContextDetails metadata={props.metadata} />}
      />
    );
  }
  return (
    <SharedTooltipTrigger
      render={button}
      label={
        <>
          <PullRequestContextDetails metadata={props.metadata} />
        </>
      }
    />
  );
}

/** An attachment where it was placed in the text: its name in the text's own color. */
function AttachmentReferenceLabel(props: { name: string; suffix?: string | null | undefined }) {
  return (
    <ContextChipLabel>
      {middleTruncateAttachmentName(props.name)}
      {props.suffix ? <span className="ms-[0.33em] text-3xs">{props.suffix}</span> : null}
    </ContextChipLabel>
  );
}

export function ImageChipButton({
  name,
  size,
  suffix,
  disabled,
  ...props
}: Omit<ComponentProps<typeof ContextChip>, "kind" | "render"> & {
  name: string;
  size: string;
  suffix?: string | null | undefined;
  disabled?: boolean | undefined;
}) {
  const gt = useGT();
  return (
    <ContextChip
      render={<button type="button" disabled={disabled} />}
      aria-label={
        suffix
          ? gt`Image attachment, ${{ name }}, ${{ size }}, ${{ status: suffix }}`
          : gt`Image attachment, ${{ name }}, ${{ size }}`
      }
      {...props}
    >
      <ImageIcon />
      <AttachmentReferenceLabel name={name} suffix={suffix} />
    </ContextChip>
  );
}

export function FileChip(props: {
  name: string;
  isVideo: boolean;
  accessibleLabel: string;
  tooltip: string;
  suffix?: string | null;
  copyMarkdown?: string;
  disabled?: boolean;
  error?: boolean;
  unresolved?: boolean;
  onOpen?: (() => void) | undefined;
}) {
  const state = props.unresolved
    ? ("unresolved" as const)
    : props.error
      ? ("invalid" as const)
      : null;
  const content = (
    <>
      {props.unresolved ? (
        <CircleDashedIcon />
      ) : props.error ? (
        <RefreshCwIcon />
      ) : props.isVideo ? (
        <FilmIcon />
      ) : (
        <PaperclipIcon />
      )}
      <AttachmentReferenceLabel name={props.name} suffix={props.suffix} />
    </>
  );
  const attributes = {
    ...(state ? { state } : {}),
    "aria-label": [props.accessibleLabel, props.suffix].filter(Boolean).join(", "),
    "data-markdown-copy": props.copyMarkdown,
    "data-context-unresolved": props.unresolved ? "true" : undefined,
  } as const;
  return (
    <SharedTooltipTrigger
      render={
        props.onOpen ? (
          <ContextChip
            render={<button type="button" disabled={props.disabled} />}
            onClick={props.onOpen}
            {...attributes}
          >
            {content}
          </ContextChip>
        ) : (
          <ContextChip tabIndex={0} {...attributes}>
            {content}
          </ContextChip>
        )
      }
      label={props.tooltip}
      className="whitespace-pre-wrap"
    />
  );
}

export function UnresolvedChip(props: { label: string; tooltip: string; copyMarkdown?: string }) {
  const gt = useGT();
  return (
    <ContextChipShell
      icon={<CircleDashedIcon />}
      label={props.label}
      state="unresolved"
      aria-label={gt`Unavailable context, ${{ label: props.label }}`}
      data-markdown-copy={props.copyMarkdown}
      tooltip={props.tooltip}
    />
  );
}
