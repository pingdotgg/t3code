import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import {
  isFailingPullRequestCheck,
  pullRequestCheckCapabilities,
} from "@t3tools/client-runtime/pull-request-checks";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { PullRequestAction, PullRequestDetail } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import Animated from "react-native-reanimated";
import { PR_ROW_LAYOUT, PR_DISCLOSURE_ENTER, PR_ROW_EXIT } from "./pullRequestAnimations";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, select, plural, part } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestAvatar } from "./PullRequestPresentation";
import { PullRequestCardRow } from "./PullRequestControls";
import { PullRequestAgentRow } from "./PullRequestAgentRow";
import { PullRequestGlyph } from "./pullRequestGlyphs";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { allowedPullRequestUpdateMethods } from "@t3tools/client-runtime/pull-request-actions";
import { PR_ACTION_ICONS, pullRequestActionLabel } from "./pullRequestActions";
import {
  checkStatus,
  pullRequestBranchSummary,
  pullRequestChecksSummary,
  pullRequestReviewSummary,
  pullRequestStatus,
} from "./pullRequestStatus";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { usePullRequestAction } from "./usePullRequestAction";
import { usePullRequestAgentActions } from "./usePullRequestAgentActions";

type RowProps = { readonly pr: PullRequestDetail; readonly params: PullRequestParams };
const STATUS_ACTIONS: readonly PullRequestAction[] = [
  "ready",
  "draft",
  "close",
  "reopen",
  "revert",
];
const CHECK_PRIORITY = {
  failure: 0,
  "action-required": 1,
  pending: 2,
  cancelled: 3,
  neutral: 4,
  skipped: 5,
  success: 6,
};

export function PullRequestStatusMenu(props: RowProps) {
  const action = usePullRequestAction(props.params, props.pr);
  const actions = STATUS_ACTIONS.filter(action.available);
  const gt = useGT();
  const m = useMessages();
  const status = pullRequestStatus(props.pr, m);
  const terminology = sourceControlClients.get(props.pr.provider).changeRequest;
  const term = changeRequestTermKind(terminology);
  const trigger = (
    <Pressable
      accessibilityRole={actions.length ? "button" : undefined}
      accessibilityLabel={gt`${select(
        { term },
        {
          mr: "Merge request",
          cr: "Change request",
          other: "Pull request",
        },
      )} status, ${{ status: status.label }}`}
      disabled={!actions.length}
      className="min-h-8 flex-row items-center gap-1.5 active:opacity-70"
    >
      <SymbolView name={status.icon} size={14} tintColorClassName={status.tint} />
      <Text className={`text-xs font-t3-medium ${status.text}`}>{status.label}</Text>
      {actions.length ? (
        <SymbolView name="chevron.down" size={9} tintColorClassName="accent-icon-muted" />
      ) : null}
    </Pressable>
  );
  if (!actions.length) return trigger;
  return (
    <Menu
      title={gt`${select(
        { term },
        {
          mr: "Merge request",
          cr: "Change request",
          other: "Pull request",
        },
      )} status`}
      actions={actions.map((id) => ({
        id,
        title: pullRequestActionLabel(id, terminology, m),
        image: PR_ACTION_ICONS[id],
        attributes: { destructive: id === "close" },
      }))}
      onPressAction={({ nativeEvent }) => {
        const selected = actions.find((id) => id === nativeEvent.event);
        if (!selected) return;
        if (selected === "close") action.confirmClose();
        else if (selected === "revert")
          action.confirm(
            selected,
            pullRequestActionLabel("revert", terminology, m),
            gt`Open a new ${select(
              { term },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )} that reverses these changes?`,
          );
        else void action.perform(selected);
      }}
    >
      {trigger}
    </Menu>
  );
}

export function PullRequestChecksRow(props: RowProps) {
  const linked = parsePullRequestAnchor(props.params.navigationUrl)?.kind === "checks";
  const [expanded, setExpanded] = useState(linked);
  const [seenNavigation, setSeenNavigation] = useState(props.params.navigationId);
  if (props.params.navigationId !== seenNavigation) {
    setSeenNavigation(props.params.navigationId);
    if (linked) setExpanded(true);
  }
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const target = pullRequestTarget(props.params);
  const connected = usePullRequestConnected(props.params.environmentId);
  const serverCapabilities = useEnvironmentServerConfig(target.environmentId)?.environment
    .capabilities;
  const canRerunScope = useAtomValue(
    composerPullRequests.rerunChecks.permissionAtom(target.environmentId),
  );
  const { canReadCheckLogs: canViewLogs, canRerunChecks } = pullRequestCheckCapabilities({
    detail: props.pr,
    serverCapabilities,
    canRerunScope,
    connected,
  });
  const rerunChecks = useAtomCommand(composerPullRequests.rerunChecks, { reportFailure: false });
  const [rerunningFailed, setRerunningFailed] = useState(false);
  const rerunningFailedRef = useRef(false);
  const checks = pullRequestChecksSummary(props.pr, m);
  const action = usePullRequestAction(props.params, props.pr);
  const definition = sourceControlClients.get(props.pr.provider);
  const hasFailingChecks = props.pr.checks.some(isFailingPullRequestCheck);
  const handleRerunFailed = async () => {
    if (rerunningFailedRef.current) return;
    rerunningFailedRef.current = true;
    setRerunningFailed(true);
    const result = await rerunChecks({ ...target, input: target.input }).finally(() => {
      rerunningFailedRef.current = false;
      setRerunningFailed(false);
    });
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Couldn't re-run checks`,
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : gt`The provider refused the re-run request.`,
      );
      return;
    }
    const outcomes = result.value.checks;
    if (outcomes.length === 0) {
      Dialog.alert(gt`No failing checks to re-run`);
      return;
    }
    const failures = outcomes.filter((entry) => !entry.rerun);
    const rerunCount = outcomes.length - failures.length;
    if (failures.length > 0) {
      Dialog.alert(
        rerunCount > 0 ? gt`Some checks could not be re-run` : gt`Couldn't re-run checks`,
        failures
          .map((entry) => (entry.detail ? `${entry.name}: ${entry.detail}` : entry.name))
          .join("\n"),
      );
    }
  };
  return (
    <Animated.View layout={PR_ROW_LAYOUT}>
      <PullRequestCardRow
        title={checks.title}
        icon={checks.icon}
        tint={checks.tint}
        value={checks.count}
        compact
        accessibilityLabel={gt`Checks, ${{ summary: checks.label }}`}
        expanded={expanded}
        onPress={() => setExpanded(!expanded)}
      />
      {expanded ? (
        <Animated.View
          layout={PR_ROW_LAYOUT}
          entering={PR_DISCLOSURE_ENTER}
          exiting={PR_ROW_EXIT}
          className="pl-8"
        >
          {props.pr.state === "open" && hasFailingChecks ? (
            <PullRequestAgentRow {...props} task="feedback" title={gt`Fix failing checks`} />
          ) : null}
          {canRerunChecks && hasFailingChecks ? (
            <PullRequestCardRow
              title={rerunningFailed ? gt`Re-running failed checks…` : gt`Re-run failed checks`}
              icon="arrow.clockwise"
              onPress={rerunningFailed ? undefined : () => void handleRerunFailed()}
            />
          ) : null}
          {action.available("approve-workflows") ? (
            <PullRequestCardRow
              title={gt`Approve workflows`}
              icon="checkmark"
              detail={gt`${plural(
                { count: props.pr.workflowApprovalsRequired ?? 0 },
                {
                  one: part`${{ count: props.pr.workflowApprovalsRequired ?? 0 }} waiting for approval`,
                  other: part`${{ count: props.pr.workflowApprovalsRequired ?? 0 }} waiting for approval`,
                },
              )}`}
              onPress={() =>
                action.confirm(
                  "approve-workflows",
                  gt`Approve workflows`,
                  gt`Allow this ${select(
                    { term: changeRequestTermKind(definition.changeRequest) },
                    {
                      mr: "merge request",
                      cr: "change request",
                      other: "pull request",
                    },
                  )}'s workflows to run? Review the workflow changes first.`,
                )
              }
            />
          ) : null}
          {[...props.pr.checks]
            .sort((a, b) => CHECK_PRIORITY[a.status] - CHECK_PRIORITY[b.status])
            .map((check) => {
              const status = checkStatus(check, m);
              const url = check.url;
              const openLogs = canViewLogs && check.placeholder !== true;
              return (
                <PullRequestCardRow
                  key={`${check.name}:${url}`}
                  title={check.name}
                  icon={status.icon}
                  tint={status.tint}
                  value={status.label}
                  detail={check.description ?? undefined}
                  onPress={
                    openLogs
                      ? () =>
                          navigation.navigate("PullRequestCheckLogs", {
                            ...props.params,
                            checkName: check.name,
                            checkStatus: check.status,
                            ...(check.description ? { checkDescription: check.description } : {}),
                            ...(url ? { checkUrl: url } : {}),
                          })
                      : url
                        ? () => void tryOpenExternalUrl(url, "pull-request")
                        : undefined
                  }
                />
              );
            })}
          {!props.pr.checks.length ? (
            <Text className="px-4 py-3 text-xs text-foreground-muted">
              <T>No checks reported.</T>
            </Text>
          ) : null}
          <PullRequestCardRow
            title={gt`Open checks on provider`}
            icon="arrow.up.right"
            onPress={() =>
              void tryOpenExternalUrl(
                definition.changeRequestChecksUrl?.(props.pr.url) ?? props.pr.url,
                "pull-request",
              )
            }
          />
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}

export function PullRequestBranchRow(props: RowProps) {
  const action = usePullRequestAction(props.params, props.pr);
  const agent = usePullRequestAgentActions(props.params, props.pr);
  const gt = useGT();
  const m = useMessages();
  const methods = action.available("update-branch")
    ? allowedPullRequestUpdateMethods(props.pr)
    : [];
  const canResolve =
    agent.canAsk && props.pr.state === "open" && props.pr.mergeability === "conflicting";
  const summary = action.busy ? gt`Updating…` : pullRequestBranchSummary(props.pr, m);
  const clean = props.pr.mergeability === "mergeable";
  const conflicting = props.pr.mergeability === "conflicting";
  const row = (
    <PullRequestCardRow
      title={
        props.pr.mergeability === "conflicting"
          ? gt`Conflicts with ${{ branch: props.pr.baseBranch }}`
          : clean
            ? gt`No conflicts with ${{ branch: props.pr.baseBranch }}`
            : gt({ context: "git branch" })`Branch`
      }
      icon={
        conflicting ? PullRequestGlyph.conflicting : clean ? "checkmark.circle" : "arrow.branch"
      }
      tint={
        conflicting
          ? "accent-danger-foreground"
          : clean
            ? "accent-adaptive-emerald-600-400"
            : undefined
      }
      value={
        conflicting || (clean && props.pr.baseComparison !== "behind" && !action.busy)
          ? undefined
          : summary
      }
      compact
      menu={methods.length > 0 || canResolve}
      accessibilityLabel={gt`Branch, ${{ summary }}`}
    />
  );
  if (!methods.length && !canResolve) return row;
  return (
    <Menu
      title={gt({ context: "git branch" })`Branch`}
      actions={[
        ...(canResolve ? [agent.menuAction("conflicts")] : []),
        ...methods.map((id) => ({
          id,
          title: gt`Update with ${select(
            { method: id },
            {
              merge: "merge",
              rebase: "rebase",
              other: part`${{ method: id }}`,
            },
          )}`,
          image: "arrow.up.circle",
        })),
      ]}
      onPressAction={({ nativeEvent }) => {
        const method = methods.find((id) => id === nativeEvent.event);
        if (method) void action.perform("update-branch", method);
        else agent.select(nativeEvent.event);
      }}
    >
      {row}
    </Menu>
  );
}

export function PullRequestReviewersRow(props: RowProps) {
  const [expanded, setExpanded] = useState(false);
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const activity = useEnvironmentQuery(
    composerPullRequests.activity(pullRequestTarget(props.params)),
  );
  const summary = pullRequestReviewSummary(props.pr, activity.data, m);
  const canWrite = useAtomValue(
    composerPullRequests.requestReviewers.permissionAtom(
      pullRequestTarget(props.params).environmentId,
    ),
  );
  const connected = usePullRequestConnected(props.params.environmentId);
  const canRequest =
    connected &&
    canWrite &&
    props.pr.state === "open" &&
    props.pr.capabilities.reviewers.request &&
    props.pr.viewerPermissions.requestReviewers;
  return (
    <Animated.View layout={PR_ROW_LAYOUT}>
      <PullRequestCardRow
        title={summary.title}
        icon={summary.icon}
        tint={summary.tint}
        value={summary.count}
        compact
        expanded={expanded}
        onPress={() => setExpanded(!expanded)}
      />
      {expanded ? (
        <Animated.View
          layout={PR_ROW_LAYOUT}
          entering={PR_DISCLOSURE_ENTER}
          exiting={PR_ROW_EXIT}
          className="pl-8"
        >
          {summary.reviews.map((review) => (
            <View
              key={review.id}
              accessibilityLabel={`${review.author?.login ?? gt`Unknown reviewer`}, ${
                review.reviewState === "APPROVED"
                  ? review.outdated
                    ? gt`Approved before the latest commit`
                    : gt({ context: "review state" })`Approved`
                  : review.reviewState === "CHANGES_REQUESTED"
                    ? gt`Changes requested`
                    : gt({ context: "review state" })`Commented`
              }`}
              className="min-h-14 flex-row items-center gap-3 px-4 py-2"
            >
              <SymbolView
                name={
                  review.reviewState === "APPROVED"
                    ? "checkmark"
                    : review.reviewState === "CHANGES_REQUESTED"
                      ? "plusminus"
                      : "bubble.left"
                }
                size={18}
                tintColorClassName={
                  review.reviewState === "APPROVED" && !review.outdated
                    ? "accent-adaptive-emerald-600-400"
                    : review.reviewState === "CHANGES_REQUESTED"
                      ? "accent-danger-foreground"
                      : "accent-icon-muted"
                }
              />
              <PullRequestAvatar actor={review.author} size={32} />
              <Text className="min-w-0 flex-1 text-sm font-t3-medium" numberOfLines={1}>
                {review.author?.login ?? gt`Unknown reviewer`}
              </Text>
              {review.reviewState === "APPROVED" && review.outdated ? (
                <Text className="shrink-0 text-sm text-foreground-muted">{gt`Outdated`}</Text>
              ) : null}
            </View>
          ))}
          {props.pr.reviewers
            .filter(
              (reviewer) =>
                !summary.reviews.some(
                  (review) => review.author?.login.toLowerCase() === reviewer.login.toLowerCase(),
                ),
            )
            .map((reviewer) => (
              <View
                key={reviewer.login}
                accessibilityLabel={gt`${{ login: reviewer.login }}, Review requested`}
                className="min-h-14 flex-row items-center gap-3 px-4 py-2"
              >
                <SymbolView name="clock" size={18} tintColorClassName="accent-icon-muted" />
                <PullRequestAvatar actor={reviewer} size={32} />
                <Text className="min-w-0 flex-1 text-sm font-t3-medium" numberOfLines={1}>
                  {reviewer.login}
                </Text>
              </View>
            ))}
          {canRequest ? (
            <PullRequestCardRow
              title={gt`Request review`}
              icon="person.badge.plus"
              onPress={() => navigation.navigate("PullRequestReviewers", props.params)}
            />
          ) : (
            <PullRequestCardRow
              title={gt`View reviewers on provider`}
              icon="arrow.up.right"
              onPress={() => void tryOpenExternalUrl(props.pr.url, "pull-request")}
            />
          )}
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}
