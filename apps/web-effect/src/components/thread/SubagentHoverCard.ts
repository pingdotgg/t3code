import {
  normalizeProviderAccentColor,
  providerAccentForegroundColor,
  providerInstanceInitials,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  resolveSubagentMetadata,
  subagentDetailPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import { readSelectedEffortValue } from "@t3tools/client-runtime/state/thread-execution";
import {
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2TurnItemStatus,
  resolveOfficialAcpRegistryIconUrl,
  type ServerConfig,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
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
  options: { readonly size: number; readonly badge: "initials" | "dot" },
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
  return h.span
    .class("relative isolate inline-flex shrink-0 items-center justify-center overflow-visible")
    .attr(
      "style",
      accent === undefined
        ? ""
        : `--provider-accent:${accent};--provider-accent-foreground:${providerAccentForegroundColor(accent)}`,
    )
    .children(
      icon,
      h.span
        .attr("aria-hidden", "true")
        .class(
          "pointer-events-none absolute z-10 flex items-center justify-center rounded-full border border-background leading-none font-semibold shadow-sm",
          accent === undefined
            ? "bg-card text-muted-foreground"
            : "bg-(--provider-accent) text-(--provider-accent-foreground)",
          options.badge === "dot"
            ? "right-[-0.1875rem] bottom-[-0.1875rem] size-2"
            : "right-[-0.1875rem] bottom-[-0.1875rem] h-3 min-w-3 px-0.5 text-5xs",
        )
        .children(
          options.badge === "initials" ? providerInstanceInitials(brand.displayName) : null,
        ),
    );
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
    )
    .children(
      subagentMark(h, brand, { size: 14, badge: "initials" }),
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
        (member.origin === "app_owned" ? threadSelection(child) : undefined);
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
      const effort = readSelectedEffortValue(
        matchingSelection,
        providerModel?.capabilities?.optionDescriptors,
      );
      const brand = subagentBrand(providers, member);
      const working = ["running", "pending", "waiting"].includes(member.status);
      const failed = member.status === "failed";
      const preview = subagentDetailPreview(member);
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
