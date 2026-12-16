import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "../../components/ui/Dialog";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import type { PullRequestDetail, PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages, select, part, plural } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SplitButton } from "../../components/ui/SplitButton";
import { useEnvironmentServerConfig } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { composerPullRequests } from "../../state/pull-requests";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  allowedPullRequestMergeMethods,
  canPerformPullRequestAction,
} from "@t3tools/client-runtime/pull-request-actions";
import {
  mergeUnavailableReason,
  MERGE_METHODS,
  mergeMethodKind,
  PR_ACTION_ICONS,
  pullRequestActionLabel,
  resolveMergeMethod,
} from "./pullRequestActions";
import {
  pullRequestStackMerge,
  pullRequestStackMergeLabel,
  singlePullRequestMergeAllowed,
} from "./pullRequestStack";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { usePullRequestAction } from "./usePullRequestAction";
import { usePullRequestPermissions } from "./usePullRequestPermissions";
import { PullRequestGlyph } from "./pullRequestGlyphs";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import type { PullRequestStackState } from "./usePullRequestStack";

export function PullRequestMergeControls(props: {
  readonly pr: PullRequestDetail;
  readonly params: PullRequestParams;
  readonly stack: PullRequestStackState;
}) {
  const { pr, stack } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const terminology = sourceControlClients.get(pr.provider).changeRequest;
  const target = pullRequestTarget(props.params);
  const permissions = usePullRequestPermissions(props.params, pr);
  const stateAction = usePullRequestAction(props.params, pr);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const serverConfig = useEnvironmentServerConfig(target.environmentId);
  const serverSettings = serverConfig?.settings;
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const runAction = useAtomCommand(composerPullRequests.runAction, { reportFailure: false });
  const refreshDetail = useAtomRefresh(composerPullRequests.detail(target));
  const refreshActivity = useAtomRefresh(composerPullRequests.activity(target));
  const [selectedMethod, setSelectedMethod] = useState<PullRequestMergeMethod | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const methods = allowedPullRequestMergeMethods(pr);
  const method = resolveMergeMethod(
    pr,
    selectedMethod,
    serverSettings
      ? resolveProjectSettings(serverSettings, target.input.projectId).settings
          .pullRequestMergeMethod
      : null,
    AsyncResult.isSuccess(preferences) ? preferences.value.pullRequestMergeMethod : undefined,
  );
  const scope = stack.stack ? pullRequestStackMerge(stack.stack, pr.number, terminology, m) : null;
  const canMergeSingle = singlePullRequestMergeAllowed({
    supportsStackActions: stack.supportsStackActions,
    hasStack: stack.stack !== null,
    isFresh: stack.isFresh,
  });
  const checkingStack =
    permissions.connected && stack.supportsStackActions && !stack.isFresh && !stack.error;
  const reason =
    (!permissions.connected
      ? gt`Reconnect to merge.`
      : mergeUnavailableReason(pr, permissions.canWrite, terminology, m)) ??
    (stack.stack
      ? !stack.supportsStackActions
        ? gt`This environment can display stacks but cannot merge them.`
        : !stack.isFresh
          ? gt`Refresh the stack before merging.`
          : scope?.reason
      : !canMergeSingle
        ? stack.error
          ? gt`Couldn't check stack membership. Refresh before merging.`
          : gt`Checking stack membership…`
        : null);
  const canMerge = !pr.mergeQueue && !busy && method !== undefined && !reason;
  const label = method
    ? scope && scope.layers.length > 1
      ? gt`${select(
          { kind: mergeMethodKind(method) },
          {
            squash: part`Squash and merge stack (${{ count: scope.layers.length }})`,
            merge: part`Create a merge commit stack (${{ count: scope.layers.length }})`,
            rebase: part`Rebase and merge stack (${{ count: scope.layers.length }})`,
            other: part`Fast-forward merge stack (${{ count: scope.layers.length }})`,
          },
        )}`
      : m(MERGE_METHODS[method].title)
    : gt`Merge unavailable`;
  const nextAction =
    pr.state === "closed" ? "reopen" : pr.state === "open" && pr.isDraft ? "ready" : null;
  // States the button itself names, instead of a reason line under it. Draft and
  // closed offer their way forward when the viewer can take it.
  const status: {
    label: string;
    icon: AppSymbolName;
    final?: boolean;
    action?: "ready" | "reopen";
  } | null =
    nextAction && stateAction.available(nextAction)
      ? {
          label: pullRequestActionLabel(nextAction, terminology, m),
          icon: PR_ACTION_ICONS[nextAction],
          final: nextAction === "reopen",
          action: nextAction,
        }
      : pr.state === "merged"
        ? {
            label: gt({ context: "pull request state" })`Merged`,
            icon: PullRequestGlyph.merged,
            final: true,
          }
        : pr.state === "closed"
          ? {
              label: gt({ context: "pull request state" })`Closed`,
              icon: PullRequestGlyph.closed,
              final: true,
            }
          : pr.isDraft
            ? {
                label: gt({ context: "pull request state" })`Draft`,
                icon: PullRequestGlyph.draft,
              }
            : pr.mergeQueue
              ? {
                  label: gt`Queued (#${{ position: pr.mergeQueue.position }}, ${select({ state: pr.mergeQueue.state }, { queued: "waiting", mergeable: "ready to merge", unmergeable: "cannot merge", locked: "locked", other: "awaiting checks" })})`,
                  icon: "clock",
                }
              : pr.mergeability === "conflicting"
                ? { label: gt`Resolve conflicts to merge`, icon: PullRequestGlyph.conflicting }
                : pr.autoMergeEnabled
                  ? {
                      label: pr.autoMergeMethod
                        ? gt`Auto-merge pending (${select(
                            { kind: mergeMethodKind(pr.autoMergeMethod) },
                            {
                              squash: "squash",
                              merge: "merge",
                              rebase: "rebase",
                              fastForward: "fast-forward",
                              other: part`${{ method: pr.autoMergeMethod }}`,
                            },
                          )})`
                        : gt`Auto-merge pending`,
                      icon: "clock",
                    }
                  : checkingStack && !busy
                    ? { label: gt`Checking stack…`, icon: PullRequestGlyph.merged }
                    : null;
  const cancelLabel = pr.mergeQueue ? gt`Remove from queue` : gt`Disable auto-merge`;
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
      (stack.stack ? stackAutoMerge && scope !== null && !scope.reason : canMergeSingle)) &&
    permissions.canWrite &&
    canPerformPullRequestAction(pr, autoAction);

  const messageMethod = method === "merge" || method === "squash" ? method : null;
  const messageActions =
    pr.capabilities.mergeMessage !== true ||
    serverConfig?.environment.capabilities.pullRequestMergeMessage !== true ||
    pr.mergeQueue ||
    stack.stack !== null ||
    messageMethod === null
      ? []
      : [
          ...(canMerge ? (["merge"] as const) : []),
          ...(canAutoMerge && autoAction === "enable-auto-merge"
            ? (["enable-auto-merge"] as const)
            : []),
        ];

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
    const response = await runAction({
      ...target,
      input: {
        ...target.input,
        action,
        // A merge lands the head on screen and refuses one that moved; a stack pins its other layers.
        ...(action !== "disable-auto-merge" && shownHeadSha
          ? { expectedHeadSha: shownHeadSha }
          : {}),
        // A cancel needs no pinned heads, so it keeps the stack scope even while the stack refreshes.
        ...(stack.stack &&
        ((action === "enable-auto-merge" && stackAutoMerge) ||
          (action === "disable-auto-merge" &&
            !pr.mergeQueue &&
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
                  resolveMergeMethod: (fresh) => {
                    if (
                      !canPerformPullRequestAction(fresh, "merge") ||
                      !allowedPullRequestMergeMethods(fresh).includes(method)
                    )
                      throw new Error(
                        gt`The ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge request",
                            cr: "change request",
                            other: "pull request",
                          },
                        )} changed. Refresh before merging.`,
                      );
                    return method;
                  },
                }
              : action === "enable-auto-merge" && method
                ? { mergeMethod: method }
                : {}),
      },
    });
    // A stack can partly merge before the provider reports a failure.
    if (!AsyncResult.isSuccess(response)) refreshDetail();
    refreshActivity();
    stack.refresh();
    pending.current = false;
    setBusy(false);
    if (AsyncResult.isFailure(response)) {
      const cause = squashAtomCommandFailure(response);
      Dialog.alert(
        gt`Couldn't complete the merge action`,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : gt`Try again.`,
      );
    }
  };
  const confirm = (action: "merge" | "enable-auto-merge" | "disable-auto-merge") => {
    // The overview refreshes on focus, so the alert merges the head it was opened on.
    const shownHeadSha = pr.headSha;
    const title =
      action === "merge"
        ? scope && scope.layers.length > 1
          ? gt`${plural(
              { count: scope.layers.length },
              {
                one: part`Merge ${{ count: scope.layers.length }} stack layers?`,
                other: part`Merge ${{ count: scope.layers.length }} stack layers?`,
              },
            )}`
          : gt`Merge ${select(
              { term: changeRequestTermKind(terminology) },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )}?`
        : action === "enable-auto-merge"
          ? gt`Enable auto-merge?`
          : pr.mergeQueue
            ? gt`Remove from queue?`
            : gt`Disable auto-merge?`;
    const message =
      action === "merge" && scope
        ? gt`Merge ${{ layers: scope.layers.map((layer) => `#${layer.number}`).join(" → ") }} into ${{ base: stack.stack?.base ?? "" }} using ${select(
            { kind: mergeMethodKind(method) },
            {
              squash: "squash",
              merge: "merge",
              rebase: "rebase",
              fastForward: "fast-forward",
              other: part`${{ method: method ?? "" }}`,
            },
          )}. Layers above #${{ number: pr.number }} stay open.`
        : action === "enable-auto-merge" && stackAutoMerge && scope
          ? gt`Merge ${{ layers: scope.layers.map((layer) => `#${layer.number}`).join(" → ") }} into ${{ base: stack.stack?.base ?? "" }} using ${select(
              { kind: mergeMethodKind(method) },
              {
                squash: "squash",
                merge: "merge",
                rebase: "rebase",
                fastForward: "fast-forward",
                other: part`${{ method: method ?? "" }}`,
              },
            )} once their requirements are met. This may happen immediately.`
          : action === "enable-auto-merge"
            ? gt`Merge #${{ number: pr.number }} using ${select(
                { kind: mergeMethodKind(method) },
                {
                  squash: "squash",
                  merge: "merge",
                  rebase: "rebase",
                  fastForward: "fast-forward",
                  other: part`${{ method: method ?? "" }}`,
                },
              )} when its requirements are met. This may happen immediately.`
            : action === "disable-auto-merge"
              ? gt`Stop the provider from automatically merging this ${select(
                  { term: changeRequestTermKind(terminology) },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )}.`
              : gt`Merge #${{ number: pr.number }} into ${{ branch: pr.baseBranch }} using ${select(
                  { kind: mergeMethodKind(method) },
                  {
                    squash: "squash",
                    merge: "merge",
                    rebase: "rebase",
                    fastForward: "fast-forward",
                    other: part`${{ method: method ?? "" }}`,
                  },
                )}.`;
    Dialog.alert(title, message, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text:
          action === "merge"
            ? label
            : action === "enable-auto-merge"
              ? gt`Enable auto-merge`
              : cancelLabel,
        onPress: () => void perform(action, shownHeadSha),
      },
    ]);
  };
  return (
    <View className="gap-2 border-t border-border-subtle p-3">
      <SplitButton
        label={
          busy || stateAction.busy
            ? gt`Working…`
            : !permissions.connected
              ? gt`Reconnect to merge`
              : (status?.label ?? label)
        }
        accessibilityLabel={
          status
            ? status.label
            : scope
              ? pullRequestStackMergeLabel(label, scope.layers.length, pr.number, m)
              : label
        }
        icon={status?.icon ?? PullRequestGlyph.merged}
        disabled={status?.action ? stateAction.busy : !canMerge || status !== null}
        loading={busy || stateAction.busy || (!status?.action && checkingStack)}
        onPress={() =>
          status?.action ? void stateAction.perform(status.action) : confirm("merge")
        }
        menuTitle={gt`Merge options`}
        actions={
          status?.final
            ? []
            : [
                ...(pr.mergeQueue ? [] : methods).map((id) => ({
                  id,
                  title: m(MERGE_METHODS[id].title),
                  state: id === method ? ("on" as const) : ("off" as const),
                  attributes: { disabled: !canMerge && !canAutoMerge },
                })),
                ...(messageActions.length > 0
                  ? [
                      {
                        id: "edit-commit-message",
                        title: gt`Edit commit message…`,
                        image: "pencil.circle",
                      },
                    ]
                  : []),
                ...(canAutoMerge
                  ? [
                      {
                        id: autoAction,
                        title: pr.autoMergeEnabled ? cancelLabel : gt`Enable auto-merge`,
                        image: "clock",
                      },
                    ]
                  : []),
              ]
        }
        onPressAction={(id) => {
          const selected = methods.find((method) => method === id);
          if (selected) {
            setSelectedMethod(selected);
            void savePreferences({ pullRequestMergeMethod: selected });
          } else if (id === "edit-commit-message" && messageActions.length > 0 && messageMethod) {
            navigation.navigate("PullRequestMergeMessage", {
              ...props.params,
              actions: messageActions,
              mergeMethod: messageMethod,
              ...(pr.headSha ? { shownHeadSha: pr.headSha } : {}),
            });
          } else if (id === autoAction && canAutoMerge) confirm(autoAction);
        }}
      />
      {permissions.connected && !status && reason ? (
        <Text className="px-1 text-xs text-foreground-muted">{reason}</Text>
      ) : null}
      {stack.error && stack.supportsStackActions ? (
        <Button label={gt`Retry stack lookup`} tone="text" onPress={stack.refresh} />
      ) : null}
    </View>
  );
}
