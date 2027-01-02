import {
  normalizeProviderAccentColor,
  providerAccentTagColors,
  providerInstanceInitials,
  providerInstanceTabMetrics,
  resolveProviderInstanceDisplayName,
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  resolveSubagentMetadata,
  subagentCardPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import { formatSelectedEffort } from "@t3tools/client-runtime/state/thread-execution";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type OrchestrationV2TurnItemStatus } from "@t3tools/contracts/orchestrationV2";
import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts/acpRegistry";
import { type ServerConfig, type ServerProvider } from "@t3tools/contracts/server";
import { resolveSelectableModel } from "@t3tools/shared/model";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  Bot,
  Check,
  CircleDashed,
  CircleX,
  Folder,
  GitBranch,
  type IconNode as LucideIconNode,
  Terminal,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { type ProjectItem, type ShellState, type ThreadItem } from "../../model.ts";
import { SubagentMember } from "../../domain/thread/timeline.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { LucideIcon } from "../../ui/index.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { AgentElapsed } from "./AgentElapsed.ts";

// apps/web SubagentAvatar/EnvironmentSubagentAvatar's branding and SubagentTooltipContent: a
// subagent's provider instance drawn with its custom name, accent and registry icon, and the
// hover card that says what the agent runs on, where it works and what it last said.

/** How a subagent's provider instance is drawn, from the providers of the machine running it. */
export interface SubagentBrand {
  /** Null when nothing here knows the provider: a remote task's driver is only a label. */
  readonly driver: string | null;
  readonly displayName: string;
  readonly accentColor: string | undefined;
  /** An ACP registry agent's own icon. */
  readonly iconUrl: string | null;
  /** The instance badge, shown when an accent or a second account of the same kind needs it. */
  readonly showBadge: boolean;
  /** The badge's letters, told apart from another account of the same kind with the same ones. */
  readonly initials: string;
  /** Some instance there shows a badge, so the status dot moves to the top. */
  readonly anyInstanceBadge: boolean;
}

type BrandedProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "displayName" | "accentColor" | "iconUrl" | "enabled"
>;

/** apps/web deriveProviderInstanceEntries, with what the badge check reads. */
const entriesOf = (providers: ReadonlyArray<BrandedProvider>) =>
  providers.map((provider) => ({
    instanceId: provider.instanceId,
    driverKind: provider.driver,
    displayName: resolveProviderInstanceDisplayName(provider),
    accentColor: normalizeProviderAccentColor(provider.accentColor),
    enabled: provider.enabled,
  }));

export function subagentBrand(
  providers: ReadonlyArray<BrandedProvider>,
  member: Pick<SubagentMember, "providerInstanceId" | "driver" | "remote">,
): SubagentBrand {
  const entries = entriesOf(providers);
  const provider = providers.find(
    (candidate) => candidate.instanceId === member.providerInstanceId,
  );
  const entry = entries.find((candidate) => candidate.instanceId === member.providerInstanceId);
  return {
    driver: provider?.driver ?? (member.remote === null ? member.driver || null : null),
    displayName: entry?.displayName ?? member.driver,
    accentColor: entry?.accentColor,
    iconUrl:
      provider?.driver === "acpRegistry"
        ? resolveOfficialAcpRegistryIconUrl(provider.iconUrl)
        : null,
    showBadge: entry !== undefined && shouldShowInstanceBadge(entry, entries),
    initials:
      entry === undefined
        ? providerInstanceInitials(member.driver)
        : resolveProviderInstanceInitials(entry, entries),
    anyInstanceBadge: entries.some((candidate) => shouldShowInstanceBadge(candidate, entries)),
  };
}

/** The brand from the driver alone, before the machine's providers arrive. */
export const driverBrand = (driver: string | null): SubagentBrand => ({
  driver,
  displayName: driver ?? "",
  accentColor: undefined,
  iconUrl: null,
  showBadge: false,
  initials: providerInstanceInitials(driver ?? ""),
  anyInstanceBadge: false,
});

export const providersOf = (config: ServerConfig | undefined): ReadonlyArray<ServerProvider> =>
  config?.providers ?? [];

/**
 * apps/web ProviderInstanceIcon at `size` px: the registry icon or the driver's mark, else the
 * bot, with the instance badge (its initials, or a plain dot) in the instance's accent.
 */
export function subagentMark<Msg>(
  h: Html.H<Msg>,
  brand: SubagentBrand,
  options: {
    readonly size: number;
    readonly badge: "initials" | "dot";
    /**
     * Where the initials tab sits: beside the logo, taking its own room (default), as a tab on a
     * compact logo would cover most of it; or hanging outside it, for round avatar slots.
     */
    readonly placement?: "inline" | "corner";
    /** The surface behind the mark, which rings the tab off the logo. */
    readonly surface?: string;
  },
) {
  const accent = brand.accentColor;
  const icon =
    brand.iconUrl !== null
      ? h.img
          .attr("src", brand.iconUrl)
          .attr("alt", "")
          .attr("style", `width:${options.size}px;height:${options.size}px`)
          .class("shrink-0 object-contain")
      : brand.driver !== null
        ? ProviderIcon(h, {
            driver: brand.driver,
            displayName: brand.displayName,
            size: options.size,
          })
        : h.span
            .class("flex text-muted-foreground")
            .children(LucideIcon(h, Bot, { size: options.size }));
  if (!brand.showBadge || brand.driver === "openaiCompatible") return icon;
  const corner = options.placement === "corner";
  return h.span
    .class("relative isolate inline-flex shrink-0 items-center justify-center overflow-visible")
    .attr(
      "style",
      accent === undefined ? "" : `--provider-accent:${accent};${accentTagStyle(accent)}`,
    )
    .children(
      icon,
      options.badge === "dot"
        ? h.span
            .attr("aria-hidden", "true")
            .class(
              "pointer-events-none absolute right-[-0.1875rem] bottom-[-0.1875rem] z-10 flex size-2 rounded-full border border-background shadow-sm",
              accent === undefined ? "bg-card" : "bg-(--provider-accent)",
            )
        : initialsTab(h, brand.initials, accent !== undefined, {
            corner,
            surface: options.surface ?? "var(--card)",
          }),
    );
}

const rem = (px: number) => `${px / 16}rem`;

/** apps/web ProviderInstanceIcon: a quiet tint of the account color, one per theme. */
function accentTagStyle(accentColor: string): string {
  const light = providerAccentTagColors(accentColor, "light");
  const dark = providerAccentTagColors(accentColor, "dark");
  return `--tag-fill-light:${light.fill};--tag-letters-light:${light.letters};--tag-fill-dark:${dark.fill};--tag-letters-dark:${dark.letters}`;
}

/** apps/web ProviderInstanceIcon's account tab at its compact size: initials readable at 9px. */
function initialsTab<Msg>(
  h: Html.H<Msg>,
  initials: string,
  accented: boolean,
  options: { readonly corner: boolean; readonly surface: string },
) {
  const tab = providerInstanceTabMetrics(14);
  return h.span
    .attr("aria-hidden", "true")
    .class(
      "pointer-events-none z-30 flex shrink-0 items-center justify-center font-bold leading-none tracking-wide whitespace-nowrap",
      options.corner ? "absolute" : "relative self-end",
      accented
        ? "bg-(--tag-fill-light) text-(--tag-letters-light) dark:bg-(--tag-fill-dark) dark:text-(--tag-letters-dark)"
        : "text-foreground",
    )
    .attr(
      "style",
      [
        `height:${rem(tab.height)}`,
        options.corner ? `width:${rem(tab.cornerWidth)}` : `padding:0 ${rem(2.5)}`,
        `border-radius:${rem(tab.borderRadius)}`,
        `font-size:${rem(tab.fontSize)}`,
        `box-shadow:0 0 0 ${rem(tab.ring)} ${options.surface}`,
        accented ? "" : "background:color-mix(in srgb, var(--foreground) 24%, var(--background))",
        options.corner
          ? `left:calc(100% - ${rem(tab.overlap)});bottom:${rem(-tab.drop)}`
          : `margin-left:${rem(-tab.overlap)};margin-bottom:${rem(-tab.drop)}`,
      ]
        .filter(Boolean)
        .join(";"),
    )
    .children(initials);
}

export function subagentStatusDot(status: OrchestrationV2TurnItemStatus) {
  switch (status) {
    case "pending":
    case "running":
    case "waiting":
      return "bg-info";
    case "idle":
      return "bg-muted-foreground/50";
    case "completed":
      return "bg-success";
    case "failed":
      return "bg-destructive";
    default:
      return "bg-muted-foreground/60";
  }
}

/**
 * apps/web SubagentAvatar: the provider instance's mark in a ring, branded as its machine names
 * it, with a status dot when given (at the top when some instance there shows a badge).
 */
export function subagentAvatar<Msg>(
  h: Html.H<Msg>,
  member: Pick<SubagentMember, "id" | "status">,
  brand: SubagentBrand,
  withStatus: boolean,
) {
  return h.span
    .key(member.id)
    .attr("aria-hidden", "true")
    .class(
      "relative inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted ring-2 ring-background",
      // Room for the account tab, so the next stacked avatar does not cover it.
      brand.driver !== null && brand.showBadge ? "mr-5" : "",
    )
    .children(
      subagentMark(h, brand, { size: 14, badge: "initials", placement: "corner" }),
      withStatus &&
        h.span.class(
          "absolute -right-px size-2 rounded-full ring-2 ring-background",
          brand.anyInstanceBadge ? "-top-px" : "-bottom-px",
          subagentStatusDot(member.status),
        ),
    );
}

/** apps/web threadRelationshipStatusLabel. */
export function subagentRelationshipStatus(status: string | null, m: M) {
  switch (status) {
    case "preparing":
    case "starting":
      return m(msg({ context: "agent status" })`Starting`);
    case "running":
    case "in_progress":
      return m(msg({ context: "agent status" })`Running`);
    case "pending":
    case "queued":
      return m(msg({ context: "agent status" })`Queued`);
    case "waiting":
    case "blocked":
      return m(msg({ context: "agent status" })`Waiting`);
    case "completed":
      return m(msg({ context: "agent status" })`Done`);
    case "failed":
    case "error":
      return m(msg({ context: "agent status" })`Failed`);
    case "cancelled":
    case "interrupted":
      return m(msg({ context: "agent status" })`Stopped`);
    case "rolled_back":
      return m(msg({ context: "agent status" })`Reverted`);
    case "resolved_native":
      return m(msg({ context: "agent status" })`Resolved (native)`);
    case "resolved_portable":
      return m(msg({ context: "agent status" })`Resolved (portable)`);
    case "consumed":
      return m(msg({ context: "agent status" })`Consumed`);
    case "superseded":
      return m(msg({ context: "agent status" })`Superseded`);
    case "idle":
      return m(msg({ context: "agent status" })`Idle`);
    default:
      return m(msg({ context: "agent status" })`Unknown`);
  }
}

/** apps/web SubagentTooltipContent's status line. */
export function subagentStatusText(m: M, status: OrchestrationV2TurnItemStatus) {
  switch (status) {
    case "idle":
      return m(msg({ context: "subagent status" })`idle`);
    case "pending":
      return m(msg({ context: "subagent status" })`pending`);
    case "running":
      return m(msg({ context: "subagent status" })`running`);
    case "waiting":
      return m(msg({ context: "subagent status" })`waiting`);
    case "completed":
      return m(msg({ context: "subagent status" })`completed`);
    case "failed":
      return m(msg({ context: "subagent status" })`failed`);
    case "cancelled":
      return m(msg({ context: "subagent status" })`cancelled`);
    case "interrupted":
      return m(msg({ context: "subagent status" })`interrupted`);
  }
}

const shellOf = (result: AsyncResult.AsyncResult<ShellState, unknown>) =>
  Option.getOrUndefined(AsyncResult.value(result));

const findThread = (shell: ShellState | undefined, threadId: ThreadId | null) =>
  threadId === null ? undefined : shell?.threads.find((thread) => thread.id === threadId);

const findProject = (shell: ShellState | undefined, thread: ThreadItem | undefined) =>
  thread === undefined
    ? undefined
    : shell?.projects.find((project: ProjectItem) => project.id === thread.projectId);

/** The model a shell thread runs, as the selection apps/web reads from the thread's shell. */
const threadSelection = (thread: ThreadItem | undefined): ModelSelection | undefined =>
  thread === undefined || thread.model.trim() === ""
    ? undefined
    : { instanceId: thread.provider, model: thread.model };

export const SubagentHoverCardProps = Schema.Struct({
  member: SubagentMember,
  /** The thread the subagent belongs to. */
  environmentId: EnvironmentId,
  threadId: ThreadId,
});

/**
 * apps/web SubagentTimelineTooltip: drawn only in the open popup, so a long list of agents reads
 * no shells or providers until one is hovered.
 */
export const SubagentHoverCard = Html.component({
  name: "SubagentHoverCard",
  props: SubagentHoverCardProps,
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { i18n: I18n },
  queries: {
    providers: {
      query: LiveServerConfig,
      args: ({ props }) => ({
        environmentId: props.member.remote?.environmentId ?? props.environmentId,
      }),
      restore: false,
    },
    parentShell: {
      query: LiveShells,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    remoteShell: {
      query: LiveShells,
      args: ({ props }) =>
        props.member.childThreadId === null && props.member.remote !== null
          ? { environmentId: props.member.remote.environmentId }
          : undefined,
      restore: false,
    },
  },
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { member } = h.props;
      const providers = providersOf(Option.getOrUndefined(AsyncResult.value(h.queries.providers)));
      const parentShell = shellOf(h.queries.parentShell);
      const childShell =
        member.childThreadId === null && member.remote !== null
          ? shellOf(h.queries.remoteShell)
          : parentShell;
      const parent = findThread(parentShell, h.props.threadId);
      const child = findThread(childShell, member.childThreadId ?? member.remote?.threadId ?? null);
      const provider = providers.find(
        (candidate) => candidate.instanceId === member.providerInstanceId,
      );
      const childSelection =
        member.modelSelection ??
        (member.origin === "app_owned" && !member.model?.trim()
          ? threadSelection(child)
          : undefined);
      const childProject = findProject(childShell, child);
      const { modelLabel, modelSlug, workspace } = resolveSubagentMetadata(
        {
          model: member.model,
          modelSelection: childSelection,
          provider,
          parentThread:
            parent === undefined
              ? undefined
              : { projectId: parent.projectId, worktreePath: parent.worktreePath ?? null },
          childThread:
            child === undefined
              ? undefined
              : { branch: child.branch, worktreePath: child.worktreePath ?? null },
          parentProject: findProject(parentShell, parent),
          childProject,
        },
        m,
      );
      const hasProjectRow =
        parent !== undefined && childProject !== undefined && childProject.id !== parent.projectId;
      const providerModel = provider?.models.find((candidate) => candidate.slug === modelSlug);
      const childModel = provider
        ? (resolveSelectableModel(provider.driver, childSelection?.model, provider.models) ??
          childSelection?.model.trim())
        : childSelection?.model.trim();
      const matchingSelection =
        childModel === modelSlug && childSelection?.instanceId === member.providerInstanceId
          ? childSelection
          : undefined;
      const effort = formatSelectedEffort(
        matchingSelection,
        providerModel?.capabilities?.optionDescriptors,
      );
      const brand = subagentBrand(providers, member);
      const working = ["running", "pending", "waiting"].includes(member.status);
      const failed = member.status === "failed";
      const preview = subagentCardPreview(member);
      const icon = (node: LucideIconNode) =>
        LucideIcon(h, node, { size: 12 }).attr("class", "size-3 shrink-0");
      return h.div.class("flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2 text-left").children(
        h.div
          .class("min-w-0 truncate text-xs leading-tight font-medium text-foreground")
          .children(member.title),
        h.div.class("grid gap-1.5 pl-0.5 text-xs text-muted-foreground").children(
          h.div
            .class("flex min-w-0 items-center gap-2")
            .children(
              h.span
                .class("flex shrink-0 opacity-60")
                .children(
                  subagentMark(
                    h,
                    { ...brand, showBadge: brand.showBadge && brand.accentColor !== undefined },
                    { size: 12, badge: "dot" },
                  ),
                ),
              h.span
                .class("min-w-0 truncate text-foreground/75")
                .children(
                  [brand.showBadge ? `${modelLabel} · ${brand.displayName}` : modelLabel, effort]
                    .filter(Boolean)
                    .join(" · "),
                ),
            ),
          h.div.class("flex min-w-0 items-center justify-between gap-4").children(
            h.span
              .class(
                "inline-flex items-center gap-1 rounded-sm font-medium capitalize",
                working
                  ? "text-info"
                  : failed
                    ? "text-error"
                    : member.status === "completed"
                      ? "text-success"
                      : "text-muted-foreground",
              )
              .children(
                icon(failed ? CircleX : member.status === "completed" ? Check : CircleDashed),
                subagentStatusText(m, member.status),
              ),
            AgentElapsed(h, {
              key: `hover-elapsed:${member.id}`,
              props: {
                environmentId: h.props.environmentId,
                status: member.status,
                startedAt: member.startedAt,
                completedAt: member.completedAt,
              },
            }),
          ),
          workspace.map(({ label, value }, index) =>
            h.div
              .key(label)
              .class("flex min-w-0 items-center gap-2")
              .children(
                icon(child?.branch && !(hasProjectRow && index === 0) ? GitBranch : Folder),
                h.span.class("sr-only").children(label),
                h.span.class("min-w-0 truncate").attr("title", value).children(value),
              ),
          ),
          preview !== null &&
            h.div
              .class("flex min-w-0 items-center gap-2")
              .children(icon(Terminal), h.span.class("min-w-0 truncate").children(preview)),
        ),
      );
    },
  })
  .pipe(Component.provide([LiveServerConfig.layer, LiveShells.layer]));
