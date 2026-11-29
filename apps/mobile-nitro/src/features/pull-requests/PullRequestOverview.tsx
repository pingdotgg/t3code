import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestAction,
  PullRequestActivity,
  PullRequestDetail,
  PullRequestMergeMethod,
} from "@t3tools/contracts";
import { createContext, useContext, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { commandError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { openUrl } from "../../platform/native.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAction, copyText, showAlert } from "../../ui/uikit.ts";
import { labelColor } from "../forge/ForgeUI.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import {
  PR_ACTION_ICONS,
  pullRequestActionLabel,
  type PullRequestActionState,
  refreshPullRequest,
} from "./pullRequestActions.ts";
import { pullRequestTarget, type PullRequestParams } from "./pullRequestDiff.ts";
import type { PullRequestPermissions } from "./pullRequestPermissions.ts";
import {
  allowedMergeMethods,
  allowedUpdateMethods,
  canPerformPullRequestAction,
  CHECK_PRIORITY,
  checkStatus,
  MERGE_METHOD_LABELS,
  mergeUnavailableReason,
  pullRequestBranchSummary,
  pullRequestChecksSummary,
  pullRequestReviewSummary,
  pullRequestStatus,
  resolveMergeMethod,
  toneColor,
} from "./pullRequestPresentation.ts";
import { PullRequestReactionPills } from "./PullRequestTimeline.tsx";
import {
  Avatar,
  CardGroup,
  CardRow,
  DiffStats,
  SectionHeading,
  SkeletonBar,
} from "./PullRequestUI.tsx";

export type Section = "overview" | "guide" | "activity";

/** What every overview row shares, so the native list's rows stay plain data. */
export type OverviewContextValue = {
  readonly params: PullRequestParams;
  readonly pr: PullRequestDetail | null;
  readonly activity: PullRequestActivity | null;
  readonly permissions: PullRequestPermissions;
  readonly action: PullRequestActionState;
  readonly section: Section;
  readonly selectSection: (section: Section) => void;
  /** The server writes review guides, so the Guide tab shows. */
  readonly guidesEnabled: boolean;
  readonly expanded: ReadonlySet<string>;
  readonly toggleExpanded: (key: string) => void;
};

export const OverviewContext = createContext<OverviewContextValue | null>(null);

export function useOverview(): OverviewContextValue {
  const value = useContext(OverviewContext);
  if (value === null) throw new Error("PullRequestScreen provides the overview context.");
  return value;
}

const STATUS_ACTIONS: ReadonlyArray<PullRequestAction> = [
  "ready",
  "draft",
  "close",
  "reopen",
  "revert",
];

function StatusMenu(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const { action } = useOverview();
  const status = pullRequestStatus(props.pr);
  const actions = STATUS_ACTIONS.filter(action.available);
  const color = toneColor(theme, status.tone);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32 }}>
      <Icon name={status.icon} size={14} color={color} />
      <Text fontSize={12} fontWeight="medium" color={color}>
        {status.label}
      </Text>
      {actions.length > 0 ? (
        <>
          <Icon name="chevron.down" size={9} color={theme.iconMuted} />
          <MenuOverlay
            accessibilityTitle={`${action.term} status, ${status.label}`}
            items={actions.map((id) => ({
              id,
              title: pullRequestActionLabel(id, action.term),
              group: "Status",
              on: false,
            }))}
            onSelect={(id) => {
              const selected = actions.find((entry) => entry === id);
              if (selected === undefined) return;
              if (selected === "close") action.confirmClose();
              else if (selected === "revert")
                action.confirm(
                  selected,
                  pullRequestActionLabel("revert", action.term),
                  `Open a new ${action.term} that reverses these changes?`,
                );
              else void action.perform(selected);
            }}
          />
        </>
      ) : null}
    </View>
  );
}

function BranchName(props: { readonly name: string }) {
  const theme = useTheme();
  return (
    <Pressable onPress={() => copyText(props.name)} layout={{ flexShrink: 1 }}>
      <Text fontSize={11} color={theme.secondary} numberOfLines={0}>
        {props.name}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's PullRequestIdentity, then the Overview / Activity tabs. */
export function PullRequestHeader(props: {
  readonly pr: PullRequestDetail;
  readonly nowMs: number;
}) {
  const theme = useTheme();
  const { section, selectSection, guidesEnabled } = useOverview();
  const { pr } = props;
  return (
    <View layout={{ gap: 20, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 20 }}>
      <View layout={{ gap: 12 }}>
        <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <StatusMenu pr={pr} />
          {pr.visibility === "private" ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="lock.fill" size={12} color={theme.iconMuted} />
              <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
                Private
              </Text>
            </View>
          ) : null}
          <DiffStats additions={pr.additions} deletions={pr.deletions} />
          <Text fontSize={11} color={theme.secondary}>
            {`${pr.changedFiles} ${pr.changedFiles === 1 ? "file" : "files"}`}
          </Text>
        </View>
        <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {pr.title}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Avatar actor={pr.author ?? null} size={20} />
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            {pr.author?.login ?? "Unknown author"}
          </Text>
          <Text fontSize={11} color={theme.secondary} numberOfLines={1}>
            {`Updated ${relativeTime(pr.updatedAt, props.nowMs)} ago`}
          </Text>
        </View>
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          <BranchName name={pr.baseBranch} />
          <View layout={{ paddingTop: 2 }}>
            <Icon name="arrow.left" size={11} color={theme.iconMuted} />
          </View>
          <BranchName name={pr.headBranch} />
        </View>
      </View>
      <SegmentedControl
        compact
        options={[
          { value: "overview" as const, label: "Overview" },
          ...(guidesEnabled ? [{ value: "guide" as const, label: "Guide" }] : []),
          { value: "activity" as const, label: "Activity" },
        ]}
        selected={section}
        onSelect={selectSection}
      />
    </View>
  );
}

function ChecksRow(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const { expanded, toggleExpanded, action } = useOverview();
  const { pr } = props;
  const open = expanded.has("checks");
  const checks = pullRequestChecksSummary(pr.checks);
  const definition = sourceControlClients.get(pr.provider);
  const shown = pr.checks.filter((check) => check.placeholder !== true);
  return (
    <View>
      <CardRow
        title={checks.title}
        icon={checks.icon}
        tint={toneColor(theme, checks.tone)}
        {...(checks.count === undefined ? {} : { value: checks.count })}
        expanded={open}
        onPress={() => toggleExpanded("checks")}
      />
      {open ? (
        <View>
          {action.available("approve-workflows") ? (
            <CardRow
              indent
              title="Approve workflows"
              icon="checkmark"
              detail={`${pr.workflowApprovalsRequired ?? 0} waiting for approval`}
              onPress={() =>
                action.confirm(
                  "approve-workflows",
                  "Approve workflows",
                  `Allow this ${action.term}'s workflows to run? Review the workflow changes first.`,
                )
              }
            />
          ) : null}
          {[...shown]
            .sort((a, b) => CHECK_PRIORITY[a.status] - CHECK_PRIORITY[b.status])
            .map((check) => {
              const status = checkStatus(check);
              const url = check.url;
              return (
                <CardRow
                  key={`${check.name}:${url}`}
                  indent
                  title={check.name}
                  icon={status.icon}
                  tint={toneColor(theme, status.tone)}
                  value={status.label}
                  {...(check.description ? { detail: check.description } : {})}
                  {...(url ? { onPress: () => openUrl(url) } : {})}
                />
              );
            })}
          {shown.length === 0 ? (
            <Text
              fontSize={12}
              color={theme.secondary}
              layout={{ paddingLeft: 48, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}
            >
              No checks reported.
            </Text>
          ) : null}
          <CardRow
            indent
            title="Open checks on provider"
            icon="arrow.up.right"
            onPress={() => openUrl(definition.changeRequestChecksUrl?.(pr.url) ?? pr.url)}
          />
        </View>
      ) : null}
    </View>
  );
}

function ReviewersRow(props: {
  readonly pr: PullRequestDetail;
  readonly activity: PullRequestActivity | null;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { expanded, toggleExpanded, permissions, params } = useOverview();
  const open = expanded.has("reviewers");
  const summary = pullRequestReviewSummary(props.pr, props.activity);
  return (
    <View>
      <CardRow
        title={summary.title}
        icon={summary.icon}
        tint={toneColor(theme, summary.tone)}
        value={summary.count}
        expanded={open}
        onPress={() => toggleExpanded("reviewers")}
      />
      {open ? (
        <View>
          {summary.reviews.map((review) => (
            <View
              key={review.id}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                minHeight: 56,
                paddingLeft: 48,
                paddingRight: 16,
                paddingTop: 8,
                paddingBottom: 8,
              }}
            >
              <Icon
                name={
                  review.reviewState === "APPROVED"
                    ? "checkmark"
                    : review.reviewState === "CHANGES_REQUESTED"
                      ? "plusminus"
                      : "bubble.left"
                }
                size={18}
                color={
                  review.reviewState === "APPROVED" && !review.outdated
                    ? theme.done
                    : review.reviewState === "CHANGES_REQUESTED"
                      ? theme.danger
                      : theme.iconMuted
                }
              />
              <Avatar actor={review.author} size={32} />
              <Text
                fontSize={14}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={1}
                layout={{ flex: 1 }}
              >
                {review.author?.login ?? "Unknown reviewer"}
              </Text>
              {review.outdated ? (
                <Text fontSize={14} color={theme.secondary}>
                  Outdated
                </Text>
              ) : null}
            </View>
          ))}
          {props.pr.reviewers
            .filter(
              (reviewer) =>
                !summary.reviews.some((review) => review.author?.login === reviewer.login),
            )
            .map((reviewer) => (
              <View
                key={reviewer.login}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 56,
                  paddingLeft: 48,
                  paddingRight: 16,
                  paddingTop: 8,
                  paddingBottom: 8,
                }}
              >
                <Icon name="clock" size={18} color={theme.iconMuted} />
                <Avatar actor={reviewer} size={32} />
                <Text
                  fontSize={14}
                  fontWeight="medium"
                  color={theme.foreground}
                  numberOfLines={1}
                  layout={{ flex: 1 }}
                >
                  {reviewer.login}
                </Text>
              </View>
            ))}
          {permissions.canRequestReviewers ? (
            <CardRow
              indent
              title="Request review"
              icon="person.badge.plus"
              onPress={() => navigation.push("PullRequestReviewers", params)}
            />
          ) : (
            <CardRow
              indent
              title="View reviewers on provider"
              icon="arrow.up.right"
              onPress={() => openUrl(props.pr.url)}
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

function BranchRow(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const { action } = useOverview();
  const { pr } = props;
  const methods = action.available("update-branch") ? allowedUpdateMethods(pr) : [];
  const summary = action.busy ? "Updating…" : pullRequestBranchSummary(pr);
  const clean = pr.mergeability === "mergeable";
  const conflicting = pr.mergeability === "conflicting";
  return (
    <View>
      <CardRow
        title={
          conflicting
            ? `Conflicts with ${pr.baseBranch}`
            : clean
              ? `No conflicts with ${pr.baseBranch}`
              : "Branch"
        }
        icon={
          conflicting ? "exclamationmark.triangle" : clean ? "checkmark.circle" : "arrow.branch"
        }
        {...(conflicting ? { tint: theme.danger } : clean ? { tint: theme.done } : {})}
        {...(conflicting || (clean && pr.baseComparison !== "behind" && !action.busy)
          ? {}
          : { value: summary })}
        menu={methods.length > 0}
      />
      {methods.length > 0 ? (
        <MenuOverlay
          accessibilityTitle={`Branch, ${summary}`}
          items={methods.map((method) => ({
            id: method,
            title: `Update with ${method}`,
            group: "Branch",
            on: false,
          }))}
          onSelect={(id) => {
            const method = methods.find((entry) => entry === id);
            if (method) void action.perform("update-branch", method);
          }}
        />
      ) : null}
    </View>
  );
}

// The method picked last, like apps/mobile's saved preference; this trial keeps it in memory.
let lastMergeMethod: PullRequestMergeMethod | undefined;

function MergeControls(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const { params, permissions, action: stateAction } = useOverview();
  const { pr } = props;
  const term = stateAction.term;
  const [selectedMethod, setSelectedMethod] = useState<PullRequestMergeMethod | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const methods = allowedMergeMethods(pr);
  const method = resolveMergeMethod(pr, selectedMethod ?? lastMergeMethod ?? null);
  const reason = !permissions.connected
    ? "Reconnect to merge."
    : mergeUnavailableReason(pr, permissions.canWrite);
  const canMerge = !busy && method !== undefined && reason === null;
  const label = method ? MERGE_METHOD_LABELS[method] : "Merge unavailable";
  const nextAction =
    pr.state === "closed" ? "reopen" : pr.state === "open" && pr.isDraft ? "ready" : null;
  // States the button names itself, instead of a reason line under it.
  const status: {
    readonly label: string;
    readonly icon: string;
    readonly final?: boolean;
    readonly action?: "ready" | "reopen";
  } | null =
    nextAction && stateAction.available(nextAction)
      ? {
          label: pullRequestActionLabel(nextAction, term),
          icon: PR_ACTION_ICONS[nextAction],
          final: nextAction === "reopen",
          action: nextAction,
        }
      : pr.state === "merged"
        ? { label: "Merged", icon: "arrow.triangle.merge", final: true }
        : pr.state === "closed"
          ? { label: "Closed", icon: "xmark.circle", final: true }
          : pr.isDraft
            ? { label: "Draft", icon: "circle.dashed" }
            : pr.mergeability === "conflicting"
              ? { label: "Resolve conflicts to merge", icon: "exclamationmark.triangle" }
              : pr.autoMergeEnabled
                ? {
                    label: pr.autoMergeMethod
                      ? `Auto-merge pending (${pr.autoMergeMethod})`
                      : "Auto-merge pending",
                    icon: "clock",
                  }
                : null;
  const autoAction = pr.autoMergeEnabled ? "disable-auto-merge" : "enable-auto-merge";
  const canAutoMerge = !busy && permissions.canWrite && canPerformPullRequestAction(pr, autoAction);

  const perform = async (
    action: "merge" | "enable-auto-merge" | "disable-auto-merge",
    shownHeadSha: string | undefined,
  ) => {
    if (
      pending.current ||
      (action !== "disable-auto-merge" && !method) ||
      (action === "merge" ? !canMerge : !canAutoMerge)
    )
      return;
    pending.current = true;
    setBusy(true);
    const target = pullRequestTarget(params);
    const result = await runAtomCommand(
      appAtomRegistry,
      pullRequests.runAction,
      {
        ...target,
        input: {
          ...target.input,
          action,
          // A merge lands the head on screen and refuses one that moved.
          ...(action !== "disable-auto-merge" && shownHeadSha
            ? { expectedHeadSha: shownHeadSha }
            : {}),
          ...(action === "merge" && method
            ? {
                // The host is re-read right before merging; a method it no longer allows refuses.
                resolveMergeMethod: (fresh: PullRequestDetail) => {
                  if (
                    !canPerformPullRequestAction(fresh, "merge") ||
                    !allowedMergeMethods(fresh).includes(method)
                  )
                    throw new Error(`The ${term} changed. Refresh before merging.`);
                  return method;
                },
              }
            : action === "enable-auto-merge" && method
              ? { mergeMethod: method }
              : {}),
        },
      },
      { reportFailure: false },
    );
    pending.current = false;
    setBusy(false);
    refreshPullRequest(params);
    const failure = commandError(result);
    if (failure !== null) showAlert("Couldn't complete the merge action", failure);
  };
  const confirm = (action: "merge" | "enable-auto-merge" | "disable-auto-merge") => {
    // The alert merges the head it was opened on.
    const shownHeadSha = pr.headSha;
    const title =
      action === "merge"
        ? `Merge ${term}?`
        : action === "enable-auto-merge"
          ? "Enable auto-merge?"
          : "Disable auto-merge?";
    const message =
      action === "enable-auto-merge"
        ? `Merge #${pr.number} using ${method ?? ""} when its requirements are met. This may happen immediately.`
        : action === "disable-auto-merge"
          ? `Stop the provider from automatically merging this ${term}.`
          : `Merge #${pr.number} into ${pr.baseBranch} using ${method ?? ""}.`;
    void confirmAction({
      title,
      message,
      actionTitle:
        action === "merge"
          ? label
          : action === "enable-auto-merge"
            ? "Enable auto-merge"
            : "Disable auto-merge",
    }).then((confirmed) => {
      if (confirmed) void perform(action, shownHeadSha);
    });
  };
  const working = busy || stateAction.busy;
  const enabled = status?.action ? !stateAction.busy : canMerge && status === null;
  const menu = status?.final
    ? []
    : [
        ...methods.map((id) => ({
          id,
          title: MERGE_METHOD_LABELS[id],
          group: "Merge method",
          on: id === method,
        })),
        ...(canAutoMerge
          ? [
              {
                id: autoAction,
                title: pr.autoMergeEnabled ? "Disable auto-merge" : "Enable auto-merge",
                group: "Auto-merge",
                on: false,
              },
            ]
          : []),
      ];
  const foreground = enabled ? theme.primaryForeground : theme.tertiary;
  return (
    <View layout={{ gap: 8, padding: 12 }}>
      <View
        layout={{ flexDirection: "row", height: 46, overflow: "hidden" }}
        style={{ background: enabled ? theme.primary : theme.subtle, cornerRadius: 23 }}
      >
        <Pressable
          onPress={() => {
            if (!enabled) return;
            if (status?.action) void stateAction.perform(status.action);
            else confirm("merge");
          }}
          layout={{
            flex: 1,
            flexDirection: "row",
            gap: 8,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Icon name={status?.icon ?? "arrow.triangle.merge"} size={16} color={foreground} />
          <Text fontSize={15} fontWeight="semibold" color={foreground} numberOfLines={1}>
            {working
              ? "Working…"
              : !permissions.connected
                ? "Reconnect to merge"
                : (status?.label ?? label)}
          </Text>
        </Pressable>
        {menu.length > 0 ? (
          <View
            layout={{ width: 48, justifyContent: "center", alignItems: "center", borderWidth: 0 }}
          >
            <View
              layout={{ position: "absolute", left: 0, top: 10, bottom: 10, width: 1 }}
              style={{ background: theme.separator }}
            />
            <Icon name="chevron.down" size={13} color={foreground} />
            <MenuOverlay
              accessibilityTitle="Merge options"
              items={menu}
              onSelect={(id) => {
                const selected = methods.find((entry) => entry === id);
                if (selected) {
                  setSelectedMethod(selected);
                  lastMergeMethod = selected;
                } else if (id === autoAction && canAutoMerge) confirm(autoAction);
              }}
            />
          </View>
        ) : null}
      </View>
      {permissions.connected && status === null && reason !== null ? (
        <Text fontSize={12} color={theme.secondary} numberOfLines={0} layout={{ paddingLeft: 4 }}>
          {reason}
        </Text>
      ) : null}
    </View>
  );
}

/** Checks, reviewers, branch and merge, in apps/mobile's card. */
export function PullRequestStatusCard(props: {
  readonly pr: PullRequestDetail;
  readonly activity: PullRequestActivity | null;
}) {
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 20 }}>
      <CardGroup>
        <ChecksRow key="checks" pr={props.pr} />
        <ReviewersRow key="reviewers" pr={props.pr} activity={props.activity} />
        <BranchRow key="branch" pr={props.pr} />
        <MergeControls key="merge" pr={props.pr} />
      </CardGroup>
    </View>
  );
}

export function PullRequestLabels(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { params, permissions } = useOverview();
  const editable = permissions.canEditLabels;
  if (props.pr.labels.length === 0 && !editable) return null;
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingBottom: 20,
      }}
    >
      {props.pr.labels.map((label) => {
        const color = labelColor(label.color);
        return (
          <View
            key={label.name}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 4,
              paddingBottom: 4,
            }}
            style={{ background: color ? `${color}20` : theme.groupedCard, cornerRadius: 16 }}
          >
            {color ? (
              <View
                layout={{ width: 6, height: 6 }}
                style={{ background: color, cornerRadius: 3 }}
              />
            ) : null}
            <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
              {label.name}
            </Text>
          </View>
        );
      })}
      {editable ? (
        <Pressable
          onPress={() => navigation.push("PullRequestLabels", params)}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 4,
            paddingBottom: 4,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 16 }}
        >
          <Icon name="tag" size={12} color={theme.foreground} />
          <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
            {props.pr.labels.length > 0 ? "Edit" : "Add labels"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const COLLAPSED_HEIGHT = 240;

/** apps/mobile's PullRequestDescription: long ones clip behind "Show more"; reactions below. */
export function PullRequestDescription(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const { params, expanded, toggleExpanded, permissions, activity } = useOverview();
  const body = props.pr.body;
  const open = expanded.has("description");
  // Nitro cannot measure the markdown before layout, so length stands in for its height.
  const long = body.length > 600 || body.split("\n").length > 12;
  return (
    <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 20 }}>
      <SectionHeading title="Description" />
      {body.trim() === "" ? (
        <Text fontSize={14} color={theme.secondary}>
          No description provided.
        </Text>
      ) : (
        <View layout={{ gap: 4 }}>
          <View layout={long && !open ? { maxHeight: COLLAPSED_HEIGHT, overflow: "hidden" } : {}}>
            <Markdown text={body} />
          </View>
          {long ? (
            <Pressable
              onPress={() => toggleExpanded("description")}
              layout={{
                flexDirection: "row",
                justifyContent: "center",
                alignItems: "center",
                gap: 4,
                minHeight: 44,
              }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                {open ? "Show less" : "Show more"}
              </Text>
              <Icon
                name={open ? "chevron.up" : "chevron.down"}
                size={10}
                color={theme.foreground}
              />
            </Pressable>
          ) : null}
        </View>
      )}
      {activity === null ||
      ((activity.reactions ?? []).length === 0 && !permissions.canReact) ? null : (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <PullRequestReactionPills
            params={params}
            reactions={activity.reactions ?? []}
            canReact={permissions.canReact}
          />
        </View>
      )}
    </View>
  );
}

/** apps/mobile's PullRequestOverviewLoading: the overview's shape while the detail loads. */
export function PullRequestOverviewLoading() {
  const theme = useTheme();
  return (
    <View layout={{ gap: 20, paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}>
      <View layout={{ gap: 12 }}>
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <SkeletonBar width={56} height={14} />
          <SkeletonBar width={64} height={14} />
        </View>
        <SkeletonBar flex height={22} />
        <SkeletonBar width={180} height={22} />
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <SkeletonBar width={20} height={20} />
          <SkeletonBar width={96} height={12} />
        </View>
      </View>
      <SkeletonBar flex height={32} />
      <CardGroup>
        <CardRow key="checks" title="Checks" icon="clock">
          <SkeletonBar width={64} height={12} />
        </CardRow>
        <CardRow key="reviews" title="Reviews" icon="bubble.left">
          <SkeletonBar width={80} height={12} />
        </CardRow>
        <CardRow key="branch" title="Branch" icon="arrow.branch" />
        <View key="merge" layout={{ padding: 12 }}>
          <View layout={{ height: 44 }} style={{ background: theme.subtle, cornerRadius: 12 }} />
        </View>
      </CardGroup>
      <View layout={{ gap: 12 }}>
        <SectionHeading title="Description" />
        <SkeletonBar flex height={16} />
        <SkeletonBar flex height={16} />
        <SkeletonBar width={220} height={16} />
      </View>
    </View>
  );
}
