import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomRefresh } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestMergeMessage, PullRequestMessageMergeMethod } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { MERGE_METHODS } from "./pullRequestActions";
import { PullRequestSheetContent } from "./PullRequestSheetContent";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { m as resolveMessage } from "../../i18n/messages";

export type PullRequestMergeMessageParams = PullRequestParams & {
  /** One button each: a PR that can merge now may also wait for its checks instead. */
  readonly actions: ReadonlyArray<"merge" | "enable-auto-merge">;
  readonly mergeMethod: PullRequestMessageMergeMethod;
  /** The head the merge controls showed; a message read for another head is not sent. */
  readonly shownHeadSha?: string;
};

export function PullRequestMergeMessageScreen({
  route,
}: StaticScreenProps<PullRequestMergeMessageParams>) {
  const params = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const target = pullRequestTarget(params);
  const query = useEnvironmentQuery(
    composerPullRequests.mergeMessage({
      environmentId: target.environmentId,
      input: { ...target.input, mergeMethod: params.mergeMethod },
    }),
  );
  const runAction = useAtomCommand(composerPullRequests.runAction, { reportFailure: false });
  const refreshDetail = useAtomRefresh(composerPullRequests.detail(target));
  const refreshActivity = useAtomRefresh(composerPullRequests.activity(target));
  const [draft, setDraft] = useState<PullRequestMergeMessage | null>(null);
  const [openedAt] = useState(Date.now);
  const refreshOnOpen = useEffectEvent(() => query.refresh());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each opening asks the host again, even while another editor holds an older answer
  useEffect(() => refreshOnOpen(), []);
  if (draft === null && query.successResult !== null && query.successResult.timestamp >= openedAt)
    setDraft(query.successResult.value);
  const [sending, setSending] = useState<"merge" | "enable-auto-merge" | null>(null);
  const busy = sending !== null;
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const title = draft?.title.trim() ?? "";
  const newerHead =
    draft !== null && params.shownHeadSha !== undefined && draft.headSha !== params.shownHeadSha;
  const canSubmit = draft !== null && title !== "" && !newerHead && !busy;
  const autoMergeOnly = !params.actions.includes("merge");
  const submit = async (action: "merge" | "enable-auto-merge") => {
    if (draft === null || !canSubmit || inFlight.current) return;
    inFlight.current = true;
    setSending(action);
    setError(null);
    const response = await runAction({
      ...target,
      input: {
        ...target.input,
        action,
        mergeMethod: params.mergeMethod,
        expectedHeadSha: draft.headSha,
        commitMessage: { title, body: draft.body },
      },
    });
    if (!AsyncResult.isSuccess(response)) refreshDetail();
    refreshActivity();
    inFlight.current = false;
    setSending(null);
    if (AsyncResult.isFailure(response)) {
      const cause = squashAtomCommandFailure(response);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, resolveMessage) ?? cause.message)
          : gt`Try again.`,
      );
      return;
    }
    if (navigation.isFocused()) navigation.goBack();
  };
  return (
    <PullRequestSheetContent
      busy={busy}
      title={gt`Commit message`}
      subtitle={`#${params.number} · ${params.repository}`}
      footer={
        <View className="gap-2">
          {params.actions.map((action, index) => (
            <Button
              key={action}
              fullWidth
              tone={index === 0 ? "contrast" : "secondary"}
              label={
                action === "enable-auto-merge"
                  ? sending === action
                    ? gt`Enabling…`
                    : gt`Enable auto-merge`
                  : sending === action
                    ? gt`Merging…`
                    : m(MERGE_METHODS[params.mergeMethod].title)
              }
              loading={sending === action}
              disabled={!canSubmit}
              onPress={() => void submit(action)}
            />
          ))}
        </View>
      }
    >
      <Text className="text-sm text-foreground-muted">
        {autoMergeOnly
          ? gt`Auto-merge writes this message when the checks pass.`
          : gt`The merge writes this message in place of the host's default.`}
      </Text>
      {draft === null ? (
        query.error !== null ? (
          <Text selectable className="text-sm text-danger-foreground">
            {query.error}
          </Text>
        ) : (
          <View className="flex-row items-center gap-2">
            <AppActivityIndicator />
            <Text className="text-sm text-foreground-muted">{gt`Loading the default message…`}</Text>
          </View>
        )
      ) : (
        <>
          {newerHead ? (
            <Text className="text-sm text-warning-foreground">
              {gt`New commits arrived since you opened this page. Refresh to review them.`}
            </Text>
          ) : null}
          <View className="gap-2">
            <Text className="text-sm font-t3-medium text-foreground">
              {gt({ context: "commit message" })`Title`}
            </Text>
            <TextInput
              accessibilityLabel={gt`Commit title`}
              value={draft.title}
              maxLength={1024}
              editable={!busy}
              onChangeText={(text) => setDraft({ ...draft, title: text.replace(/[\r\n]+/g, " ") })}
              className="min-h-12 rounded-[20px] bg-grouped-card px-4 text-base text-foreground"
            />
          </View>
          <View className="gap-2">
            <Text className="text-sm font-t3-medium text-foreground">
              {gt`Extended description`}
            </Text>
            <TextInput
              multiline
              accessibilityLabel={gt`Extended description`}
              value={draft.body}
              maxLength={65_536}
              editable={!busy}
              placeholder={gt`Optional`}
              placeholderTextColorClassName="accent-foreground-muted"
              onChangeText={(body) => setDraft({ ...draft, body })}
              className="min-h-48 rounded-[20px] bg-grouped-card p-4 text-base text-foreground"
              style={{ textAlignVertical: "top" }}
            />
          </View>
        </>
      )}
      {error ? (
        <Text selectable className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </PullRequestSheetContent>
  );
}
