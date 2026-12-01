import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestAction,
  PullRequestActivity,
  PullRequestDetail,
  PullRequestListEntry,
  PullRequestMergeMethod,
  PullRequestSummary,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { createContext, memo, useContext, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";
import { msg } from "gt-i18n";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, pullRequests } from "../../state/forge.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { openUrl } from "../../platform/native.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAction, copyText, showAlert } from "../../ui/uikit.ts";
import { singlePullRequestMergeAllowed } from "@t3tools/client-runtime/pull-request-stack";
import { labelColor, TextButton } from "../forge/ForgeUI.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import { ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import {
  changeRequestTermKind,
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
  mergeMethodKind,
  mergeUnavailableReason,
  pullRequestBranchSummary,
  pullRequestChecksSummary,
  pullRequestListReview,
  pullRequestReviewSummary,
  pullRequestStatus,
  resolveMergeMethod,
  toneColor,
} from "./pullRequestPresentation.ts";
import { pullRequestStackMerge, type PullRequestStackState } from "./pullRequestStack.ts";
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
  readonly stack: PullRequestStackState;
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
  const m = useMessages();
  const { action } = useOverview();
  const status = pullRequestStatus(props.pr);
  const statusLabel = m(status.label);
  const term = changeRequestTermKind(action.term);
  const actions = STATUS_ACTIONS.filter(action.available);
  const color = toneColor(theme, status.tone);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32 }}>
      <Icon name={status.icon} size={14} color={color} />
      <Text fontSize={12} fontWeight="medium" color={color}>
        {statusLabel}
      </Text>
      {actions.length > 0 ? (
        <>
          <Icon name="chevron.down" size={9} color={theme.iconMuted} />
          <MenuOverlay
            accessibilityTitle={m(
              msg(
                "{term, select, mr {Merge request} cr {Change request} other {Pull request}} status, {status}",
                { term, status: statusLabel },
              ),
            )}
            items={actions.map((id) => ({
              id,
              title: pullRequestActionLabel(id, action.term, m),
              group: m(msg("Status")),
              on: false,
            }))}
            onSelect={(id) => {
              const selected = actions.find((entry) => entry === id);
              if (selected === undefined) return;
              if (selected === "close") action.confirmClose();
              else if (selected === "revert")
                action.confirm(
                  selected,
                  pullRequestActionLabel("revert", action.term, m),
                  m(
                    msg(
                      "Open a new {term, select, mr {merge request} cr {change request} other {pull request}} that reverses these changes?",
                      { term },
                    ),
                  ),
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

export type PullRequestHeaderIdentity =
  | PullRequestDetail
  | PullRequestListEntry
  | PullRequestSummary;

function StatusBadge(props: { readonly pr: PullRequestHeaderIdentity }) {
  const theme = useTheme();
  const m = useMessages();
  const status = pullRequestStatus({
    state: props.pr.state,
    isDraft: props.pr.isDraft === true,
  });
  const color = toneColor(theme, status.tone);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32 }}>
      <Icon name={status.icon} size={14} color={color} />
      <Text fontSize={12} fontWeight="medium" color={color}>
        {m(status.label)}
      </Text>
    </View>
  );
}

/** apps/mobile's PullRequestIdentity, then the Overview / Activity tabs. */
export const PullRequestHeader = memo(function PullRequestHeader(props: {
  readonly pr: PullRequestHeaderIdentity;
  readonly nowMs: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { section, selectSection, guidesEnabled } = useOverview();
  const { pr } = props;
  const isDetail = "capabilities" in pr;
  const hasStats =
    pr.additions !== undefined &&
    pr.deletions !== undefined &&
    (isDetail || pr.additions + pr.deletions > 0);
  const changedFiles = "changedFiles" in pr ? pr.changedFiles : undefined;
  return (
    <View layout={{ gap: 20, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 20 }}>
      <View layout={{ gap: 12 }}>
        <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          {isDetail ? <StatusMenu pr={pr} /> : <StatusBadge pr={pr} />}
          {"visibility" in pr && pr.visibility === "private" ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="lock.fill" size={12} color={theme.iconMuted} />
              <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
                {m(msg("Private"))}
              </Text>
            </View>
          ) : null}
          {hasStats ? <DiffStats additions={pr.additions!} deletions={pr.deletions!} /> : null}
          {changedFiles !== undefined ? (
            <Text fontSize={11} color={theme.secondary}>
              {m(
                msg("{count, plural, one {{count} file} other {{count} files}}", {
                  count: changedFiles,
                }),
              )}
            </Text>
          ) : (
            <SkeletonBar width={48} height={12} />
          )}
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
            {pr.author?.login ?? m(msg("Unknown author"))}
          </Text>
          <Text fontSize={11} color={theme.secondary} numberOfLines={1}>
            {m(msg("Updated {time} ago", { time: relativeTime(pr.updatedAt, props.nowMs) }))}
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
          { value: "overview" as const, label: m(msg("Overview")) },
          ...(guidesEnabled
            ? [
                {
                  value: "guide" as const,
                  label: m(msg("Guide", { $context: "review guide tab" })),
                },
              ]
            : []),
          { value: "activity" as const, label: m(msg("Activity")) },
        ]}
        selected={section}
        onSelect={selectSection}
      />
    </View>
  );
});

function ChecksRow(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const m = useMessages();
  const { expanded, toggleExpanded, action } = useOverview();
  const { pr } = props;
  const open = expanded.has("checks");
  const checks = pullRequestChecksSummary(pr.checks, m);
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
              title={m(msg("Approve workflows"))}
              icon="checkmark"
              detail={m(
                msg(
                  "{count, plural, one {{count} waiting for approval} other {{count} waiting for approval}}",
                  { count: pr.workflowApprovalsRequired ?? 0 },
                ),
              )}
              onPress={() =>
                action.confirm(
                  "approve-workflows",
                  m(msg("Approve workflows")),
                  m(
                    msg(
                      "Allow this {term, select, mr {merge request} cr {change request} other {pull request}}''s workflows to run? Review the workflow changes first.",
                      { term: changeRequestTermKind(action.term) },
                    ),
                  ),
                )
              }
            />
          ) : null}
          {[...shown]
            .sort((a, b) => CHECK_PRIORITY[a.status] - CHECK_PRIORITY[b.status])
            .map((check) => {
              const status = checkStatus(check, m);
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
              {m(msg("No checks reported."))}
            </Text>
          ) : null}
          <CardRow
            indent
            title={m(msg("Open checks on provider"))}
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
  const m = useMessages();
  const { expanded, toggleExpanded, permissions, params } = useOverview();
  const open = expanded.has("reviewers");
  const summary = pullRequestReviewSummary(props.pr, props.activity, m);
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
                {review.author?.login ?? m(msg("Unknown reviewer"))}
              </Text>
              {review.outdated ? (
                <Text fontSize={14} color={theme.secondary}>
                  {m(msg("Outdated"))}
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
              title={m(msg("Request review"))}
              icon="person.badge.plus"
              onPress={() => navigation.push("PullRequestReviewers", params)}
            />
          ) : (
            <CardRow
              indent
              title={m(msg("View reviewers on provider"))}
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
  const m = useMessages();
  const { action } = useOverview();
  const { pr } = props;
  const methods = action.available("update-branch") ? allowedUpdateMethods(pr) : [];
  const summary = action.busy ? m(msg("Updating…")) : pullRequestBranchSummary(pr, m);
  const clean = pr.mergeability === "mergeable";
  const conflicting = pr.mergeability === "conflicting";
  return (
    <View>
      <CardRow
        title={
          conflicting
            ? m(msg("Conflicts with {branch}", { branch: pr.baseBranch }))
            : clean
              ? m(msg("No conflicts with {branch}", { branch: pr.baseBranch }))
              : m(msg("Branch", { $context: "git branch" }))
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
          accessibilityTitle={m(msg("Branch, {summary}", { summary }))}
          items={methods.map((method) => ({
            id: method,
            title: m(
              msg("Update with {method, select, merge {merge} rebase {rebase} other {{method}}}", {
                method,
              }),
            ),
            group: m(msg("Branch", { $context: "git branch" })),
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

function MergeControls(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const m = useMessages();
  const { params, permissions, action: stateAction, stack } = useOverview();
  const { pr } = props;
  const term = stateAction.term;
  const termKind = changeRequestTermKind(term);
  const preferences = useAtomValue(preferencesAtom);
  const serverSettings = useAtomValue(
    serverEnvironment.configValueAtom(params.environmentId),
  )?.settings;
  const [selectedMethod, setSelectedMethod] = useState<PullRequestMergeMethod | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const methods = allowedMergeMethods(pr);
  const projectDefault = serverSettings
    ? resolveProjectSettings(serverSettings, params.projectId).settings.pullRequestMergeMethod
    : null;
  const method = resolveMergeMethod(
    pr,
    selectedMethod,
    projectDefault,
    preferences.pullRequestMergeMethod,
  );
  // A merge through a stacked layer lands every open layer below it, as in apps/mobile.
  const scope = stack.stack ? pullRequestStackMerge(stack.stack, pr.number, pr.provider, m) : null;
  const canMergeSingle = singlePullRequestMergeAllowed({
    supportsStackActions: stack.supportsStackActions,
    hasStack: stack.stack !== null,
    isFresh: stack.isFresh,
  });
  const checkingStack =
    permissions.connected && stack.supportsStackActions && !stack.isFresh && stack.error === null;
  const reason =
    (!permissions.connected
      ? m(msg("Reconnect to merge."))
      : mergeUnavailableReason(pr, permissions.canWrite, termKind, m)) ??
    (stack.stack
      ? !stack.supportsStackActions
        ? m(msg("This environment can display stacks but cannot merge them."))
        : !stack.isFresh
          ? m(msg("Refresh the stack before merging."))
          : (scope?.reason ?? null)
      : !canMergeSingle
        ? stack.error
          ? m(msg("Couldn't check stack membership. Refresh before merging."))
          : m(msg("Checking stack membership…"))
        : null);
  const canMerge = !busy && method !== undefined && reason === null;
  const label = method
    ? scope && scope.layers.length > 1
      ? m(
          msg(
            "{kind, select, squash {Squash and merge stack ({count})} merge {Create a merge commit stack ({count})} rebase {Rebase and merge stack ({count})} other {Fast-forward merge stack ({count})}}",
            { kind: mergeMethodKind(method), count: scope.layers.length },
          ),
        )
      : m(MERGE_METHOD_LABELS[method])
    : m(msg("Merge unavailable"));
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
          label: pullRequestActionLabel(nextAction, term, m),
          icon: PR_ACTION_ICONS[nextAction],
          final: nextAction === "reopen",
          action: nextAction,
        }
      : pr.state === "merged"
        ? {
            label: m(msg("Merged", { $context: "pull request state" })),
            icon: "arrow.triangle.merge",
            final: true,
          }
        : pr.state === "closed"
          ? {
              label: m(msg("Closed", { $context: "pull request state" })),
              icon: "git.pull-request.closed",
              final: true,
            }
          : pr.isDraft
            ? {
                label: m(msg("Draft", { $context: "pull request state" })),
                icon: "git.pull-request.draft",
              }
            : pr.mergeability === "conflicting"
              ? { label: m(msg("Resolve conflicts to merge")), icon: "exclamationmark.triangle" }
              : pr.autoMergeEnabled
                ? {
                    label: pr.autoMergeMethod
                      ? m(
                          msg(
                            "Auto-merge pending ({kind, select, squash {squash} merge {merge} rebase {rebase} fastForward {fast-forward} other {{method}}})",
                            {
                              kind: mergeMethodKind(pr.autoMergeMethod),
                              method: pr.autoMergeMethod,
                            },
                          ),
                        )
                      : m(msg("Auto-merge pending")),
                    icon: "clock",
                  }
                : checkingStack && !busy
                  ? { label: m(msg("Checking stack…")), icon: "arrow.triangle.merge" }
                  : null;
  const autoAction = pr.autoMergeEnabled ? "disable-auto-merge" : "enable-auto-merge";
  // A stack auto-merge request on this layer also covers the open layers below it.
  const stackAutoMerge =
    stack.stack !== null &&
    stack.supportsStackActions &&
    stack.isFresh &&
    pr.capabilities.stackAutoMerge === true;
  const canAutoMerge =
    !busy &&
    (autoAction === "disable-auto-merge" ||
      (stack.stack ? stackAutoMerge && scope !== null && scope.reason === null : canMergeSingle)) &&
    permissions.canWrite &&
    canPerformPullRequestAction(pr, autoAction);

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
          // A cancel needs no pinned heads, so it keeps the stack scope while the stack refreshes.
          ...(stack.stack &&
          ((action === "enable-auto-merge" && stackAutoMerge) ||
            (action === "disable-auto-merge" &&
              stack.supportsStackActions &&
              pr.capabilities.stackAutoMerge === true))
            ? { stackNumber: stack.stack.number }
            : {}),
          ...(action === "enable-auto-merge" && method && stackAutoMerge && scope
            ? { expectedStackHeads: scope.heads, mergeMethod: method }
            : action === "merge" && method && stack.stack && scope
              ? {
                  stackNumber: stack.stack.number,
                  expectedStackHeads: scope.heads,
                  mergeMethod: method,
                }
              : action === "merge" && method
                ? {
                    // The host is re-read right before merging; a method it no longer allows refuses.
                    resolveMergeMethod: (fresh: PullRequestDetail) => {
                      if (
                        !canPerformPullRequestAction(fresh, "merge") ||
                        !allowedMergeMethods(fresh).includes(method)
                      )
                        throw new Error(
                          mNow(
                            msg(
                              "The {term, select, mr {merge request} cr {change request} other {pull request}} changed. Refresh before merging.",
                              { term: termKind },
                            ),
                          ),
                        );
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
    // A stack can partly merge before the provider reports a failure.
    stack.refresh();
    const failure = commandError(result);
    if (failure !== null) showAlert(mNow(msg("Couldn't complete the merge action")), failure);
  };
  const confirm = (action: "merge" | "enable-auto-merge" | "disable-auto-merge") => {
    // The alert merges the head it was opened on.
    const shownHeadSha = pr.headSha;
    const layers = scope?.layers.map((layer) => `#${layer.number}`).join(" → ") ?? "";
    const kind = mergeMethodKind(method);
    const title =
      action === "merge"
        ? scope && scope.layers.length > 1
          ? m(
              msg(
                "{count, plural, one {Merge {count} stack layers?} other {Merge {count} stack layers?}}",
                { count: scope.layers.length },
              ),
            )
          : m(
              msg(
                "Merge {term, select, mr {merge request} cr {change request} other {pull request}}?",
                { term: termKind },
              ),
            )
        : action === "enable-auto-merge"
          ? m(msg("Enable auto-merge?"))
          : m(msg("Disable auto-merge?"));
    const message =
      action === "merge" && scope
        ? m(
            msg(
              "Merge {layers} into {base} using {kind, select, squash {squash} merge {merge} rebase {rebase} fastForward {fast-forward} other {{method}}}. Layers above #{number} stay open.",
              {
                layers,
                base: stack.stack?.base ?? "",
                kind,
                method: method ?? "",
                number: pr.number,
              },
            ),
          )
        : action === "enable-auto-merge" && stackAutoMerge && scope
          ? m(
              msg(
                "Merge {layers} into {base} using {kind, select, squash {squash} merge {merge} rebase {rebase} fastForward {fast-forward} other {{method}}} once their requirements are met. This may happen immediately.",
                { layers, base: stack.stack?.base ?? "", kind, method: method ?? "" },
              ),
            )
          : action === "enable-auto-merge"
            ? m(
                msg(
                  "Merge #{number} using {kind, select, squash {squash} merge {merge} rebase {rebase} fastForward {fast-forward} other {{method}}} when its requirements are met. This may happen immediately.",
                  { number: pr.number, kind, method: method ?? "" },
                ),
              )
            : action === "disable-auto-merge"
              ? m(
                  msg(
                    "Stop the provider from automatically merging this {term, select, mr {merge request} cr {change request} other {pull request}}.",
                    { term: termKind },
                  ),
                )
              : m(
                  msg(
                    "Merge #{number} into {branch} using {kind, select, squash {squash} merge {merge} rebase {rebase} fastForward {fast-forward} other {{method}}}.",
                    { number: pr.number, branch: pr.baseBranch, kind, method: method ?? "" },
                  ),
                );
    void confirmAction({
      title,
      message,
      actionTitle:
        action === "merge"
          ? label
          : action === "enable-auto-merge"
            ? m(msg("Enable auto-merge"))
            : m(msg("Disable auto-merge")),
    }).then((confirmed) => {
      if (confirmed) void perform(action, shownHeadSha);
    });
  };
  const working = busy || stateAction.busy;
  const loading = working || (!status?.action && checkingStack);
  const enabled = status?.action ? !stateAction.busy : canMerge && status === null;
  const menu = status?.final
    ? []
    : [
        ...methods.map((id) => ({
          id,
          title: m(MERGE_METHOD_LABELS[id]),
          group: "",
          on: id === method,
          disabled: !canMerge && !canAutoMerge,
        })),
        ...(canAutoMerge
          ? [
              {
                id: autoAction,
                title: pr.autoMergeEnabled
                  ? m(msg("Disable auto-merge"))
                  : m(msg("Enable auto-merge")),
                group: "",
                on: false,
                systemImage: "clock",
                disabled: false,
              },
            ]
          : []),
      ];
  const menuEnabled = menu.some((item) => item.disabled !== true);
  const textColor = enabled ? theme.prominentActionForeground : theme.muted;
  const iconColor = enabled ? theme.prominentActionForeground : theme.iconMuted;
  return (
    <View layout={{ gap: 8, padding: 12 }}>
      <View
        layout={{ flexDirection: "row", overflow: "hidden" }}
        style={{
          background: enabled ? theme.prominentAction : theme.subtleStrong,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        <Pressable
          onPress={() => {
            if (!enabled) return;
            if (status?.action) void stateAction.perform(status.action);
            else confirm("merge");
          }}
          layout={{
            flex: 1,
            minHeight: 44,
            minWidth: 0,
            flexDirection: "row",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 8,
            paddingBottom: 8,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          {loading ? (
            <ActivityIndicator layout={{ width: 16, height: 16 }} />
          ) : (
            <Icon name={status?.icon ?? "arrow.triangle.merge"} size={16} color={iconColor} />
          )}
          <Text
            fontSize={14}
            fontWeight="semibold"
            color={textColor}
            textAlign="center"
            numberOfLines={2}
            layout={{ flexShrink: 1 }}
          >
            {working
              ? m(msg("Working…"))
              : !permissions.connected
                ? m(msg("Reconnect to merge"))
                : (status?.label ?? label)}
          </Text>
        </Pressable>
        {menu.length > 0 ? (
          <View
            layout={{
              width: 44,
              minHeight: 44,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <View
              layout={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 1 }}
              style={{ background: theme.borderSubtle }}
            />
            <Icon name="chevron.down" size={13} color={iconColor} />
            {menuEnabled ? (
              <MenuOverlay
                accessibilityTitle={m(msg("Merge options"))}
                items={menu}
                onSelect={(id) => {
                  const selected = methods.find((entry) => entry === id);
                  if (selected) {
                    setSelectedMethod(selected);
                    void savePreferences({ pullRequestMergeMethod: selected });
                  } else if (id === autoAction && canAutoMerge) confirm(autoAction);
                }}
              />
            ) : null}
          </View>
        ) : null}
      </View>
      {permissions.connected && status === null && reason !== null ? (
        <Text fontSize={12} color={theme.secondary} numberOfLines={0} layout={{ paddingLeft: 4 }}>
          {reason}
        </Text>
      ) : null}
      {stack.error !== null && stack.supportsStackActions ? (
        <TextButton label={m(msg("Retry stack lookup"))} onPress={stack.refresh} />
      ) : null}
    </View>
  );
}

/** apps/mobile's PullRequestStackCard: this layer's place in its stack, opening into the layers. */
export function PullRequestStackCard(props: { readonly number: number }) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const m = useMessages();
  const { params, stack: state, expanded, toggleExpanded } = useOverview();
  const stack = state.stack;
  if (stack === null) return null;
  const open = expanded.has("stack");
  const position = stack.layers.findIndex((layer) => layer.number === props.number) + 1;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 20 }}>
      <CardGroup>
        <CardRow
          key="stack"
          title={m(msg("Stack", { $context: "stacked pull requests" }))}
          icon="square.stack.3d.up"
          value={
            state.isFresh
              ? m(msg("{position} of {total}", { position, total: stack.layers.length }))
              : m(msg("{position} of {total} · saved", { position, total: stack.layers.length }))
          }
          expanded={open}
          onPress={() => toggleExpanded("stack")}
        />
        {open
          ? stack.layers.map((layer, index) => {
              const selected = layer.number === props.number;
              const status = pullRequestStatus({
                state: layer.state,
                isDraft: layer.isDraft === true,
              });
              return (
                <CardRow
                  key={`layer:${layer.number}`}
                  title={layer.title ?? layer.headBranch}
                  icon={status.icon}
                  tint={toneColor(theme, status.tone)}
                  value={
                    selected
                      ? m(msg("Current", { $context: "current stack layer" }))
                      : m(status.label)
                  }
                  detail={`#${layer.number} · ${m(
                    msg("{position} of {total}", {
                      position: index + 1,
                      total: stack.layers.length,
                    }),
                  )}`}
                  {...(selected
                    ? {}
                    : {
                        onPress: () =>
                          navigation.push("PullRequest", {
                            environmentId: params.environmentId,
                            projectId: params.projectId,
                            ...(params.host ? { host: params.host } : {}),
                            repository: params.repository,
                            number: layer.number,
                            title: layer.title ?? `#${layer.number}`,
                          }),
                      })}
                />
              );
            })
          : null}
        {open ? (
          <Text
            key="base"
            fontSize={12}
            color={theme.secondary}
            numberOfLines={0}
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}
          >
            {m(
              msg(
                "Base: {base}. Open a layer to review it or merge the stack through that layer.",
                { base: stack.base },
              ),
            )}
          </Text>
        ) : null}
      </CardGroup>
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
  const m = useMessages();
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
            {props.pr.labels.length > 0
              ? m(msg("Edit", { $context: "verb, edit labels" }))
              : m(msg("Add labels"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const COLLAPSED_HEIGHT = 240;

function hasMoreLines(text: string, limit: number): boolean {
  let count = 0;
  let idx = -1;
  while ((idx = text.indexOf("\n", idx + 1)) !== -1) {
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

/** apps/mobile's PullRequestDescription: long ones clip behind "Show more"; reactions below. */
export const PullRequestDescription = memo(function PullRequestDescription(props: {
  readonly pr: PullRequestDetail;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { params, expanded, toggleExpanded, permissions, activity } = useOverview();
  const body = props.pr.body;
  const open = expanded.has("description");
  // Nitro cannot measure the markdown before layout, so length stands in for its height.
  const long = body.length > 600 || hasMoreLines(body, 12);
  return (
    <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 20 }}>
      <SectionHeading title={m(msg("Description"))} />
      {body.trim() === "" ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("No description provided."))}
        </Text>
      ) : (
        <View layout={{ gap: 4 }}>
          <View
            layout={
              long && !open
                ? { maxHeight: COLLAPSED_HEIGHT, overflow: "hidden" }
                : { maxHeight: undefined, overflow: "visible" }
            }
          >
            <ForgeMarkdown text={body} />
            {long && !open ? (
              <View
                isUserInteractionEnabled={false}
                layout={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 64 }}
                style={{
                  background: {
                    type: "linear-gradient",
                    colors: [theme.screenClear, theme.screen],
                    locations: [0, 0.85],
                    start: { x: 0.5, y: 0 },
                    end: { x: 0.5, y: 1 },
                  },
                }}
              />
            ) : null}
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
                {open ? m(msg("Show less")) : m(msg("Show more"))}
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
});

/** apps/mobile's PullRequestOverviewLoading: seeds known summary fields while full detail loads. */
export function PullRequestOverviewLoading(props: {
  readonly summary?: PullRequestListEntry | PullRequestSummary | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { summary } = props;
  if (summary != null) {
    const review = pullRequestListReview({
      reviewDecision: summary.reviewDecision ?? undefined,
      viewerReviewRequested: "viewerReviewRequested" in summary && summary.viewerReviewRequested,
    });
    const conflicting = summary.mergeability === "conflicting";
    const clean = summary.mergeability === "mergeable";
    const labels = "labels" in summary ? summary.labels : [];
    return (
      <View layout={{ gap: 20, paddingBottom: 20 }}>
        <PullRequestStackCard number={summary.number} />
        <View layout={{ paddingLeft: 16, paddingRight: 16 }}>
          <CardGroup>
            <CardRow
              key="checks"
              title={
                summary.checksState === "passing"
                  ? m(msg("Checks completed"))
                  : summary.checksState === "failing"
                    ? m(msg("Checks failing"))
                    : summary.checksState === "pending"
                      ? m(msg("Checks running"))
                      : m(msg("Checks", { $context: "CI checks row" }))
              }
              icon={
                summary.checksState === "passing"
                  ? "checkmark.circle"
                  : summary.checksState === "failing"
                    ? "exclamationmark.circle"
                    : "clock"
              }
              tint={
                summary.checksState === "passing"
                  ? theme.done
                  : summary.checksState === "failing"
                    ? theme.danger
                    : theme.iconMuted
              }
            >
              <SkeletonBar width={64} height={12} />
            </CardRow>
            <CardRow
              key="reviews"
              title={review ? m(review.label) : m(msg("Reviews"))}
              icon={review?.icon ?? "bubble.left"}
              tint={review ? toneColor(theme, review.tone) : theme.iconMuted}
            >
              <SkeletonBar width={80} height={12} />
            </CardRow>
            <CardRow
              key="branch"
              title={
                conflicting
                  ? m(msg("Conflicts with {branch}", { branch: summary.baseBranch }))
                  : clean
                    ? m(msg("No conflicts with {branch}", { branch: summary.baseBranch }))
                    : m(msg("Branch", { $context: "git branch" }))
              }
              icon={
                conflicting
                  ? "exclamationmark.triangle"
                  : clean
                    ? "checkmark.circle"
                    : "arrow.branch"
              }
              tint={conflicting ? theme.danger : clean ? theme.done : theme.iconMuted}
            />
            <View key="merge" layout={{ padding: 12 }}>
              <View
                layout={{ height: 44 }}
                style={{
                  background: theme.subtleStrong,
                  cornerRadius: 12,
                  cornerCurve: "continuous",
                }}
              />
            </View>
          </CardGroup>
        </View>
        {labels.length > 0 ? (
          <View
            layout={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 6,
              paddingLeft: 16,
              paddingRight: 16,
            }}
          >
            {labels.map((label) => (
              <View
                key={label.name}
                layout={{
                  paddingLeft: 10,
                  paddingRight: 10,
                  paddingTop: 4,
                  paddingBottom: 4,
                }}
                style={{ background: labelColor(label.color) ?? theme.subtle, cornerRadius: 16 }}
              >
                <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                  {label.name}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16 }}>
          <SectionHeading title={m(msg("Description"))} />
          <SkeletonBar flex height={16} />
          <SkeletonBar flex height={16} />
          <SkeletonBar width={220} height={16} />
        </View>
      </View>
    );
  }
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
        <CardRow key="checks" title={m(msg("Checks", { $context: "CI checks row" }))} icon="clock">
          <SkeletonBar width={64} height={12} />
        </CardRow>
        <CardRow key="reviews" title={m(msg("Reviews"))} icon="bubble.left">
          <SkeletonBar width={80} height={12} />
        </CardRow>
        <CardRow
          key="branch"
          title={m(msg("Branch", { $context: "git branch" }))}
          icon="arrow.branch"
        />
        <View key="merge" layout={{ padding: 12 }}>
          <View
            layout={{ height: 44 }}
            style={{
              background: theme.subtleStrong,
              cornerRadius: 12,
              cornerCurve: "continuous",
            }}
          />
        </View>
      </CardGroup>
      <View layout={{ gap: 12 }}>
        <SectionHeading title={m(msg("Description"))} />
        <SkeletonBar flex height={16} />
        <SkeletonBar flex height={16} />
        <SkeletonBar width={220} height={16} />
      </View>
    </View>
  );
}
