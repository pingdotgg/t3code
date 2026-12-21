import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  pullRequestMergeMessageDraft,
  pullRequestMergeMessageDraftState,
  type PullRequestMergeMessageAction,
  type PullRequestMergeMessageDraft,
} from "@t3tools/client-runtime/pull-request-merge-message";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { refreshPullRequest } from "./pullRequestActions.ts";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { MERGE_METHOD_LABELS } from "./pullRequestPresentation.ts";
import { ErrorText, PrimaryButton } from "./PullRequestUI.tsx";

/** apps/mobile's PullRequestMergeMessageScreen: the commit a squash or merge writes. */
export function PullRequestMergeMessageScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestMergeMessage"];
  const target = pullRequestTarget(params);
  const messageAtom = pullRequests.mergeMessage({
    environmentId: target.environmentId,
    input: { ...target.input, mergeMethod: params.mergeMethod },
  });
  const result = useAtomValue(messageAtom);
  const refresh = useAtomRefresh(messageAtom);
  const [openedAt] = useState(Date.now);
  const refreshOnOpen = useEffectEvent(() => {
    if (!result.waiting && (result._tag === "Success" ? result.timestamp : 0) < openedAt) refresh();
  });
  // Each opening asks the host again, even while another editor holds an older answer.
  useEffect(() => refreshOnOpen(), []);
  const [draft, setDraft] = useState<PullRequestMergeMessageDraft | null>(null);
  if (
    draft === null &&
    result._tag === "Success" &&
    !result.waiting &&
    result.timestamp >= openedAt
  )
    setDraft(pullRequestMergeMessageDraft(result.value, params.shownHeadSha));
  const [sending, setSending] = useState<PullRequestMergeMessageAction | null>(null);
  const busy = sending !== null;
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const latestHeadSha = AsyncResult.getOrElse(result, () => null)?.headSha;
  const draftState = pullRequestMergeMessageDraftState(draft, latestHeadSha, m);
  const canSubmit = draftState.canSubmit && !busy;
  const autoMergeOnly = !params.actions.includes("merge");
  const submit = (action: PullRequestMergeMessageAction) => {
    if (draft === null || !canSubmit || inFlight.current) return;
    inFlight.current = true;
    dismissKeyboard();
    setSending(action);
    setError(null);
    void runAtomCommand(
      appAtomRegistry,
      pullRequests.runAction,
      {
        ...target,
        input: {
          ...target.input,
          action,
          mergeMethod: params.mergeMethod,
          expectedHeadSha: draft.headSha,
          commitMessage: { title: draft.title.trim(), body: draft.body },
        },
      },
      { reportFailure: false },
    ).then((response) => {
      inFlight.current = false;
      setSending(null);
      refreshPullRequest(params);
      const failure = commandError(response);
      if (failure !== null) {
        setError(failure);
        // A refused merge usually means new commits, so ask which head the host has now.
        refresh();
        return;
      }
      if (navigation.isFocused()) navigation.goBack();
    });
  };
  const loadError =
    result._tag === "Failure" && draft === null ? formatQueryError(result.cause) : null;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("Commit message")),
          subtitle: `#${params.number} · ${params.repository}`,
        }}
      />
      <ScrollPage
        gap={12}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={16}
        background={theme.screen}
      >
        <Text key="description" fontSize={14} color={theme.secondary} numberOfLines={0}>
          {autoMergeOnly
            ? m(msg("Auto-merge writes this message when the checks pass."))
            : m(msg("The merge writes this message in place of the host's default."))}
        </Text>
        {draftState.hasNewCommits && latestHeadSha !== undefined ? (
          <View key="new-commits" layout={{ gap: 8 }}>
            <Text fontSize={14} color={theme.warningForeground} numberOfLines={0}>
              {m(
                msg(
                  "New commits arrived since you opened this page. Review them before you include them.",
                ),
              )}
            </Text>
            <PrimaryButton
              tone="secondary"
              label={m(msg("Include new commits"))}
              enabled={!busy}
              onPress={() =>
                setDraft((current) => current && { ...current, headSha: latestHeadSha })
              }
            />
          </View>
        ) : null}
        {draft === null ? (
          loadError === null ? (
            <View key="loading" layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <ActivityIndicator layout={{ width: 16, height: 16 }} />
              <Text fontSize={14} color={theme.secondary}>
                {m(msg("Loading the default message…"))}
              </Text>
            </View>
          ) : null
        ) : (
          <View key="title" layout={{ gap: 8 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {m(msg({ context: "commit message" })`Title`)}
            </Text>
            <View
              style={{ background: theme.groupedCard, cornerRadius: 20 }}
              layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
            >
              <TextInput
                defaultValue={draft.title}
                onBeforeTextChange={(edit) => edit.proposedText.replace(/[\r\n]+/g, " ")}
                onTextChanged={(change) =>
                  setDraft((current) => current && { ...current, title: change.text })
                }
                layout={{ height: 44 }}
              />
            </View>
          </View>
        )}
        {draft === null ? null : (
          <View key="body" layout={{ gap: 8 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {m(msg("Extended description"))}
            </Text>
            <View
              style={{ background: theme.groupedCard, cornerRadius: 20 }}
              layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
            >
              <TextInput
                multiline
                defaultValue={draft.body}
                placeholder={m(msg("Optional"))}
                onTextChanged={(change) =>
                  setDraft((current) => current && { ...current, body: change.text })
                }
                layout={{ height: undefined, minHeight: 192, maxHeight: 420 }}
              />
            </View>
          </View>
        )}
        {params.actions.map((action, index) => (
          <PrimaryButton
            key={action}
            tone={index === 0 ? "contrast" : "secondary"}
            label={
              action === "enable-auto-merge"
                ? sending === action
                  ? m(msg("Enabling…"))
                  : m(msg("Enable auto-merge"))
                : sending === action
                  ? m(msg("Merging…"))
                  : m(MERGE_METHOD_LABELS[params.mergeMethod])
            }
            enabled={canSubmit}
            onPress={() => submit(action)}
          />
        ))}
        <ErrorText key="error" message={draftState.error ?? error ?? loadError} />
      </ScrollPage>
    </View>
  );
}
