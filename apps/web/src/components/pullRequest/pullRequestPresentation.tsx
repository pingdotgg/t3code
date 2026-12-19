import { Spinner } from "~/components/ui/spinner";
import {
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
  type EnvironmentId,
  type PullRequestActor,
  type PullRequestCheck,
  type PullRequestCheckStatus,
  type PullRequestChecksState,
  type PullRequestLabel,
  type PullRequestMergeability,
  type PullRequestReviewDecision,
  type PullRequestState,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleSlashIcon,
  CircleXIcon,
  OctagonXIcon,
  UserCheckIcon,
  UserRoundIcon,
  UserRoundXIcon,
} from "lucide-react";
import { mSource, msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react";
import {
  Children,
  createContext,
  type CSSProperties,
  isValidElement,
  type ReactNode,
  useContext,
  useState,
} from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import type { MessageResolver } from "~/i18n/messages";
import { useOpenLink } from "~/browser/useOpenLink";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { Badge } from "../ui/badge";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { PullRequestReviewOutcome } from "./pullRequestDetail.logic";
import { pullRequestLabelColor } from "./pullRequestList.logic";
import {
  PULL_REQUEST_STATE_PRESENTATION,
  PullRequestGlyph,
  type PullRequestStatePresentation,
  type PullRequestGlyphIcon,
} from "./pullRequestIcons";

export function PullRequestLabelChip({
  label,
  size = "sm",
  className,
  focusable = false,
  children,
}: {
  label: Pick<PullRequestLabel, "name" | "color" | "description">;
  size?: "sm" | "default";
  className?: string;
  focusable?: boolean;
  children?: ReactNode;
}) {
  const color = pullRequestLabelColor(label.color);
  const badge = (
    <Badge
      size={size}
      variant={color ? "label" : "secondary"}
      className={cn("min-w-0 max-w-40 shrink justify-start", className)}
      {...(focusable && label.description ? { tabIndex: 0 } : {})}
      {...(color ? { style: { "--label": color } as CSSProperties } : {})}
    >
      <span className="truncate" dir={textDirection(label.name)}>
        {label.name}
      </span>
      {label.description ? <span className="sr-only">: {label.description}</span> : null}
      {children}
    </Badge>
  );
  if (!label.description) return badge;
  return <SharedTooltipTrigger render={badge} label={label.description} />;
}

export function ApprovalNote() {
  return (
    <T>Without write access, your approval is visible but doesn't count toward required reviews.</T>
  );
}

export function reviewDecisionPresentation(decision: PullRequestReviewDecision) {
  switch (decision) {
    case "approved":
      return {
        Icon: UserCheckIcon,
        label: msg({ context: "review decision" })`Approved`,
        toneClassName: CHECK_STATUS_PRESENTATION.success.toneClassName,
      };
    case "changes-requested":
      return {
        Icon: UserRoundXIcon,
        label: msg("Changes requested"),
        toneClassName: "text-amber-600/90 dark:text-amber-400/80",
      };
    case "review-required":
      return {
        Icon: UserRoundIcon,
        label: msg("Awaiting review"),
        toneClassName: "text-muted-foreground/60",
      };
  }
}

export function PullRequestReviewDecisionGlyph({
  decision,
  labeled = false,
}: {
  decision: PullRequestReviewDecision;
  labeled?: boolean;
}) {
  const m = useMessages();
  const presentation = reviewDecisionPresentation(decision);
  return (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0 items-center gap-1" />}
      disabled={labeled}
      label={m(presentation.label)}
    >
      <presentation.Icon aria-hidden className={cn("size-3.5", presentation.toneClassName)} />
      <span className={labeled ? undefined : "sr-only"}>{m(presentation.label)}</span>
    </SharedTooltipTrigger>
  );
}

export function resolvePullRequestState(
  input: {
    readonly state: PullRequestState;
    readonly isDraft: boolean;
  },
  resolve: MessageResolver = mSource,
): PullRequestStatePresentation {
  const key = input.state === "open" && input.isDraft ? "draft" : input.state;
  const presentation = PULL_REQUEST_STATE_PRESENTATION[key];
  return { ...presentation, label: resolve(presentation.label) };
}

export interface PullRequestConflictPresentation {
  readonly label: string;
  readonly toneClassName: string;
  readonly Icon: PullRequestGlyphIcon;
}

export function resolvePullRequestConflict(
  input: {
    readonly state: PullRequestState;
    readonly isDraft: boolean;
    readonly mergeability?: PullRequestMergeability;
    readonly baseBranch?: string;
  },
  resolve: MessageResolver,
): PullRequestConflictPresentation | null {
  if (input.state !== "open" || input.isDraft || input.mergeability !== "conflicting") {
    return null;
  }
  return {
    label: input.baseBranch
      ? resolve(msg`Conflicts with ${{ baseBranch: input.baseBranch }}`)
      : resolve(msg("Has conflicts")),
    toneClassName: "text-destructive",
    Icon: PullRequestGlyph.conflicting,
  };
}

export function PullRequestStateGlyph({
  state,
  isDraft,
  className,
}: {
  state: PullRequestState;
  isDraft: boolean;
  className?: string;
}) {
  const m = useMessages();
  const presentation = resolvePullRequestState({ state, isDraft }, m);
  return (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={presentation.label}
    >
      <presentation.Icon
        role="img"
        aria-label={presentation.label}
        className={cn("size-4 shrink-0", presentation.toneClassName, className)}
      />
    </SharedTooltipTrigger>
  );
}

export function PullRequestConflictGlyph({
  state,
  isDraft,
  mergeability,
  baseBranch,
  className,
}: {
  state: PullRequestState;
  isDraft: boolean;
  mergeability?: PullRequestMergeability;
  baseBranch?: string;
  className?: string;
}) {
  const m = useMessages();
  const presentation = resolvePullRequestConflict(
    {
      state,
      isDraft,
      ...(mergeability === undefined ? {} : { mergeability }),
      ...(baseBranch === undefined ? {} : { baseBranch }),
    },
    m,
  );
  if (presentation === null) return null;
  return (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={presentation.label}
    >
      <presentation.Icon
        role="img"
        aria-label={presentation.label}
        className={cn("size-4 shrink-0", presentation.toneClassName, className)}
      />
    </SharedTooltipTrigger>
  );
}

const CHECK_STATUS_PRESENTATION = {
  pending: {
    label: msg({ context: "check status" })`Running`,
    Icon: Spinner,
    toneClassName: "text-amber-500",
  },
  "action-required": {
    label: msg("Awaiting action"),
    Icon: CircleDotIcon,
    toneClassName: "text-amber-600 dark:text-amber-400/90",
  },
  success: {
    label: msg({ context: "check status" })`Passed`,
    Icon: CircleCheckIcon,
    toneClassName: "text-emerald-600 dark:text-emerald-300/90",
  },
  failure: {
    label: msg({ context: "check status" })`Failed`,
    Icon: CircleXIcon,
    toneClassName: "text-destructive",
  },
  cancelled: {
    label: msg({ context: "check status" })`Cancelled`,
    Icon: OctagonXIcon,
    toneClassName: "text-muted-foreground/70",
  },
  skipped: {
    label: msg({ context: "check status" })`Skipped`,
    Icon: CircleSlashIcon,
    toneClassName: "text-muted-foreground/70",
  },
  neutral: {
    label: msg({ context: "check status" })`Neutral`,
    Icon: CircleDashedIcon,
    toneClassName: "text-muted-foreground/70",
  },
} as const satisfies Record<
  PullRequestCheckStatus,
  { label: string | Msg; Icon: typeof CircleCheckIcon | typeof Spinner; toneClassName: string }
>;

function isWorkflowApprovalCheck(check: Pick<PullRequestCheck, "status" | "url">): boolean {
  return (
    check.status === "action-required" &&
    check.url !== null &&
    /\/actions\/runs\/\d+(?:\/|$)/u.test(check.url)
  );
}

export function pullRequestCheckStatusLabel(
  check: Pick<PullRequestCheck, "status" | "url">,
  resolve: MessageResolver = mSource,
): string {
  return isWorkflowApprovalCheck(check)
    ? resolve(msg("Awaiting approval"))
    : resolve(CHECK_STATUS_PRESENTATION[check.status].label);
}

export function PullRequestCheckStatusIcon({ status }: { status: PullRequestCheckStatus }) {
  const presentation = CHECK_STATUS_PRESENTATION[status];
  return (
    <presentation.Icon
      aria-hidden
      className={cn("size-3.5 shrink-0", presentation.toneClassName)}
    />
  );
}

const CHECKS_STATE_PRESENTATION = {
  passing: {
    label: msg("All checks have passed"),
    Icon: CircleCheckIcon,
    toneClassName: CHECK_STATUS_PRESENTATION.success.toneClassName,
  },
  failing: {
    label: msg("Some checks were not successful"),
    Icon: CircleXIcon,
    toneClassName: "text-destructive",
  },
  pending: {
    label: msg("Some checks haven't completed yet"),
    Icon: CircleDotIcon,
    toneClassName: "text-amber-600 dark:text-amber-400/90",
  },
} as const satisfies Record<
  PullRequestChecksState,
  { label: string; Icon: typeof CircleCheckIcon; toneClassName: string }
>;

export function pullRequestChecksStatePresentation(
  state: PullRequestChecksState,
  resolve: MessageResolver = mSource,
) {
  const presentation = CHECKS_STATE_PRESENTATION[state];
  return { ...presentation, label: resolve(presentation.label) };
}

export function pullRequestChecksState(
  checks: ReadonlyArray<PullRequestCheck>,
): PullRequestChecksState | null {
  if (checks.length === 0) return null;
  const statuses = new Set(checks.map((check) => check.status));
  if (statuses.has("failure") || statuses.has("cancelled")) return "failing";
  if (statuses.has("pending") || statuses.has("action-required")) return "pending";
  return statuses.has("success") ? "passing" : null;
}

const REVIEW_OUTCOME_PRESENTATION = {
  approved: {
    label: msg({ context: "review outcome" })`Approved`,
    staleLabel: msg({
      context: "tooltip: this approval was given before the latest commits were pushed",
    })`Approved earlier changes`,
    Icon: CircleCheckIcon,
    toneClassName: "text-emerald-600 dark:text-emerald-300/90",
    ringClassName: "ring-2 ring-emerald-500 dark:ring-emerald-400",
    staleRingClassName:
      "ring-2 ring-[color-mix(in_srgb,var(--color-emerald-500)_35%,var(--background))] dark:ring-[color-mix(in_srgb,var(--color-emerald-400)_35%,var(--background))]",
    fillClassName: "fill-emerald-500 dark:fill-emerald-400",
    badgeVariant: "success",
  },
  "changes-requested": {
    label: msg("Changes requested"),
    staleLabel: msg({
      context:
        "tooltip: the reviewer requested changes on an older version, before the latest commits",
    })`Changes requested earlier changes`,
    Icon: CircleXIcon,
    toneClassName: "text-destructive",
    ringClassName: "ring-2 ring-destructive",
    staleRingClassName: "ring-2 ring-[color-mix(in_srgb,var(--destructive)_35%,var(--background))]",
    fillClassName: "fill-destructive",
    badgeVariant: "error",
  },
  dismissed: {
    label: msg("Review dismissed"),
    staleLabel: msg({
      context: "tooltip: a review of an older version, before the latest commits, was dismissed",
    })`Review dismissed earlier changes`,
    Icon: CircleDashedIcon,
    toneClassName: "text-muted-foreground/70",
    ringClassName: "ring-2 ring-muted-foreground/60",
    staleRingClassName:
      "ring-2 ring-[color-mix(in_srgb,var(--contrast-muted-foreground)_30%,var(--background))]",
    fillClassName: "fill-muted-foreground",
    badgeVariant: "outline",
  },
} as const satisfies Record<
  PullRequestReviewOutcome,
  {
    label: string | Msg;
    staleLabel: string | Msg;
    Icon: typeof CircleCheckIcon;
    toneClassName: string;
    ringClassName: string;
    staleRingClassName: string;
    fillClassName: string;
    badgeVariant: "success" | "error" | "outline";
  }
>;

export function pullRequestReviewOutcomeToneClassName(outcome: PullRequestReviewOutcome): string {
  return REVIEW_OUTCOME_PRESENTATION[outcome].toneClassName;
}

// Mix rings with the background to prevent avatars showing through their overlap.
export function pullRequestReviewOutcomeRingClassName(
  outcome: PullRequestReviewOutcome,
  stale = false,
): string {
  const presentation = REVIEW_OUTCOME_PRESENTATION[outcome];
  return stale ? presentation.staleRingClassName : presentation.ringClassName;
}

export function pullRequestReviewOutcomeStaleLabel(
  outcome: PullRequestReviewOutcome,
  resolve: MessageResolver = mSource,
): string {
  return resolve(REVIEW_OUTCOME_PRESENTATION[outcome].staleLabel);
}

export function PullRequestReviewOutcomeIcon({
  outcome,
  className,
}: {
  outcome: PullRequestReviewOutcome;
  className?: string;
}) {
  const presentation = REVIEW_OUTCOME_PRESENTATION[outcome];
  return (
    <presentation.Icon
      aria-hidden
      className={cn("size-3.5 shrink-0", presentation.toneClassName, className)}
    />
  );
}

// Ring color alone blends into colorful bot avatars; the glyph gives each verdict a shape.
export function PullRequestReviewOutcomeAvatarBadge({
  outcome,
  stale = false,
}: {
  outcome: PullRequestReviewOutcome;
  stale?: boolean;
}) {
  const presentation = REVIEW_OUTCOME_PRESENTATION[outcome];
  return (
    <presentation.Icon
      aria-hidden
      strokeWidth={3}
      className={cn(
        "absolute -right-1 -bottom-1 size-3 text-background",
        presentation.fillClassName,
        stale && "opacity-50",
      )}
    />
  );
}

export function pullRequestReviewOutcomeLabel(
  outcome: PullRequestReviewOutcome,
  resolve: MessageResolver = mSource,
): string {
  return resolve(REVIEW_OUTCOME_PRESENTATION[outcome].label);
}

export function PullRequestReviewOutcomeBadge({
  outcome,
  className,
}: {
  outcome: PullRequestReviewOutcome;
  className?: string;
}) {
  const m = useMessages();
  const presentation = REVIEW_OUTCOME_PRESENTATION[outcome];
  return (
    <Badge size="sm" variant={presentation.badgeVariant} className={className}>
      <span className="inline-flex items-baseline gap-1">
        <presentation.Icon aria-hidden className="size-3 self-center" />
        <span>{m(presentation.label)}</span>
      </span>
    </Badge>
  );
}

/** Where the server fetches an avatar the client cannot load from the host itself. */
export const PullRequestAvatarSourceContext = createContext<{
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository: string;
} | null>(null);

export function PullRequestActorAvatar({
  actor,
  className,
}: {
  actor: PullRequestActor | null;
  className?: string;
}) {
  const source = useContext(PullRequestAvatarSourceContext);
  const avatarUrl = actor?.avatarUrl ?? null;
  const fetchUrl = avatarUrl === null ? null : sourceControlClients.mediaUrl(avatarUrl)?.fetchUrl;
  const login = actor?.login ?? "ghost";
  return source !== null && fetchUrl != null ? (
    <HostActorAvatar
      environmentId={source.environmentId}
      resource={{
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: source.cwd,
        url: fetchUrl,
        repository: source.repository,
      }}
      avatarUrl={avatarUrl}
      login={login}
      className={className}
    />
  ) : (
    <ActorAvatarImage
      sources={avatarUrl === null ? [] : [avatarUrl]}
      login={login}
      className={className}
    />
  );
}

function HostActorAvatar({
  environmentId,
  resource,
  avatarUrl,
  login,
  className,
}: {
  environmentId: EnvironmentId;
  resource: AssetResource;
  avatarUrl: string | null;
  login: string;
  className: string | undefined;
}) {
  const asset = useAssetUrlState(environmentId, resource);
  return (
    <ActorAvatarImage
      // Minting never contacts the host, so the direct URL stays as a fallback for a failed load.
      sources={[
        ...(asset._tag === "Success" ? [asset.url] : []),
        ...(asset._tag !== "Loading" && avatarUrl !== null ? [avatarUrl] : []),
      ]}
      login={login}
      className={className}
    />
  );
}

export function ActorAvatarImage({
  sources,
  login,
  className,
}: {
  sources: readonly string[];
  login: string;
  className: string | undefined;
}) {
  const [failedSrcs, setFailedSrcs] = useState<readonly string[]>([]);
  const src = sources.find((candidate) => !failedSrcs.includes(candidate));
  return src === undefined ? (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground",
        className,
      )}
    >
      {[...login][0]?.toUpperCase()}
    </span>
  ) : (
    <img
      aria-hidden
      alt=""
      src={src}
      loading="lazy"
      className={cn("size-4 shrink-0 rounded-full bg-muted object-cover", className)}
      onError={() => setFailedSrcs((failed) => [...failed, src])}
    />
  );
}

export function PullRequestActorLabel({
  actor,
  className,
  variant = "label",
  tooltip = true,
  profileUrl,
  threadRef = null,
}: {
  actor: PullRequestActor | null;
  className?: string;
  variant?: "label" | "avatar";
  tooltip?: boolean;
  profileUrl?: string | null;
  threadRef?: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const openLink = useOpenLink(threadRef);
  const login = actor?.login ?? "ghost";
  const label = (
    <span className={cn("flex min-w-0 items-baseline", variant === "label" && "gap-1.5")}>
      <PullRequestActorAvatar actor={actor} className="self-center" />
      <span className={variant === "label" ? "truncate font-medium text-foreground" : "sr-only"}>
        {login}
      </span>
    </span>
  );
  const placement = cn("flex min-w-0 shrink", className);
  if (!tooltip) return <span className={placement}>{label}</span>;
  return (
    <SharedTooltipTrigger
      render={
        profileUrl ? (
          <InlineButton
            className={placement}
            render={
              <a
                href={profileUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={gt`Open ${{ login }}'s profile`}
              />
            }
            onClick={(event) => {
              event.preventDefault();
              void openLink(profileUrl, { event }).catch(console.error);
            }}
          />
        ) : (
          <span className={placement} />
        )
      }
      label={
        <>
          {actor?.name && actor.name !== login ? `${actor.name} (@${login})` : login}
          {profileUrl ? ` · ${gt`Open profile`}` : ""}
        </>
      }
    >
      {label}
    </SharedTooltipTrigger>
  );
}

export function PullRequestDiffStat({
  formatCount = formatDiffCount,
  additions,
  deletions,
  className,
}: {
  formatCount?: typeof formatDiffCount;
  additions: number;
  deletions: number;
  className?: string;
}) {
  const gt = useGT();
  if (additions === 0 && deletions === 0) {
    return null;
  }
  return (
    <span
      role="group"
      aria-label={gt`${{ additions }} additions, ${{ deletions }} deletions`}
      className={cn("inline-flex items-baseline gap-1 tabular-nums", className)}
    >
      <span aria-hidden="true" className="text-diff-addition-foreground">
        +{formatCount(additions)}
      </span>
      <span aria-hidden="true" className="text-diff-deletion">
        -{formatCount(deletions)}
      </span>
    </span>
  );
}

function separatorKey(segment: ReactNode): string {
  return `separator:${isValidElement(segment) ? String(segment.key) : String(segment)}`;
}

export function PullRequestMetaLine({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const segments = Children.toArray(children);
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {segments.flatMap((segment, index) =>
        index === 0
          ? segment
          : [
              <span
                aria-hidden
                className="shrink-0 text-muted-foreground/50"
                key={separatorKey(segment)}
              >
                ·
              </span>,
              segment,
            ],
      )}
    </span>
  );
}

/** The short label beside the checks icon; null when every check passed. */
export function pullRequestChecksCountLabel(
  checks: ReadonlyArray<PullRequestCheck>,
  resolve: MessageResolver = mSource,
): string | null {
  const count = (statuses: ReadonlyArray<PullRequestCheckStatus>) =>
    checks.filter((check) => statuses.includes(check.status)).length;
  const failed = count(["failure", "cancelled"]);
  if (failed > 0) {
    return resolve(
      msg`${plural(
        { count: failed },
        {
          one: part`${{ count: failed }} failed`,
          other: part`${{ count: failed }} failed`,
        },
      )}`,
    );
  }
  const awaitingAction = count(["action-required"]);
  if (awaitingAction > 0) {
    return resolve(
      msg`${plural(
        { count: awaitingAction },
        {
          one: part`${{ count: awaitingAction }} awaiting action`,
          other: part`${{ count: awaitingAction }} awaiting action`,
        },
      )}`,
    );
  }
  const running = count(["pending"]);
  if (running > 0) {
    return resolve(
      msg`${plural(
        { count: running },
        {
          one: part`${{ count: running }} running`,
          other: part`${{ count: running }} running`,
        },
      )}`,
    );
  }
  return null;
}

export function summarizePullRequestChecks(
  checks: ReadonlyArray<PullRequestCheck>,
  resolve: MessageResolver = mSource,
): string {
  if (checks.length === 0) return resolve(msg("No checks reported"));
  const actionRequired = checks.filter((check) => check.status === "action-required");
  const workflowApprovalRequired = actionRequired.filter(isWorkflowApprovalCheck).length;
  const otherActionRequired = actionRequired.length - workflowApprovalRequired;
  const failed = checks.filter(
    (check) => check.status === "failure" || check.status === "cancelled",
  ).length;
  const pending = checks.filter((check) => check.status === "pending").length;
  const passed = checks.filter((check) => check.status === "success").length;
  if (failed > 0) return resolve(msg`${{ failed }} of ${{ total: checks.length }} failing`);
  if (workflowApprovalRequired > 0 && otherActionRequired > 0) {
    return resolve(
      msg`${plural(
        { workflows: workflowApprovalRequired },
        {
          one: part`${{ workflows: workflowApprovalRequired }} workflow`,
          other: part`${{ workflows: workflowApprovalRequired }} workflows`,
        },
      )} and ${plural(
        { checks: otherActionRequired },
        {
          one: part`${{ checks: otherActionRequired }} check`,
          other: part`${{ checks: otherActionRequired }} checks`,
        },
      )} awaiting action`,
    );
  }
  if (workflowApprovalRequired > 0) {
    return resolve(
      msg`${plural(
        { count: workflowApprovalRequired },
        {
          one: part`${{ count: workflowApprovalRequired }} workflow awaiting approval`,
          other: part`${{ count: workflowApprovalRequired }} workflows awaiting approval`,
        },
      )}`,
    );
  }
  if (otherActionRequired > 0) {
    return resolve(
      msg`${plural(
        { count: otherActionRequired },
        {
          one: part`${{ count: otherActionRequired }} check awaiting action`,
          other: part`${{ count: otherActionRequired }} checks awaiting action`,
        },
      )}`,
    );
  }
  if (pending > 0) return resolve(msg`${{ pending }} of ${{ total: checks.length }} running`);
  return passed === checks.length
    ? resolve(msg("All checks passed"))
    : resolve(msg`${{ passed }} of ${{ total: checks.length }} passing`);
}
