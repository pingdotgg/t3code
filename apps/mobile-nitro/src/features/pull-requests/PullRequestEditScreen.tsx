import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "react-nitro-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import {
  PullRequestCompletionSuggestions,
  usePullRequestCompletions,
} from "./PullRequestCompletions.tsx";
import { changeRequestTerm, changeRequestTermKind } from "./pullRequestActions.ts";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { ErrorText, PrimaryButton } from "./PullRequestUI.tsx";

/** apps/mobile's PullRequestEditScreen: a pull request's title or description, or a comment. */
export function PullRequestEditScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestEdit"];
  const target = pullRequestTarget(params);
  const detailResult = useAtomValue(pullRequests.detail(target));
  const pr = AsyncResult.getOrElse(detailResult, () => null);
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const canWrite = useAtomValue(
    (params.field === "comment" ? pullRequests.updateComment : pullRequests.update).permissionAtom(
      params.environmentId,
    ),
  );
  const original =
    params.field === "comment"
      ? params.comment.body
      : params.field === "title"
        ? (pr?.title ?? null)
        : (pr?.body ?? null);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? original ?? "";
  // Titles take no mentions or references, as in apps/mobile.
  const completions = usePullRequestCompletions({
    environmentId: params.environmentId,
    projectId: params.projectId,
    support: params.field === "title" ? null : (pr?.capabilities ?? null),
    onChangeText: setDraft,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const allowed =
    params.field === "comment"
      ? permissions.canEditComment(params.comment)
      : permissions.canEditChangeRequest;
  // Name the first thing in the way, so the notice says what would actually fix it.
  const readOnlyReason =
    pr === null || allowed
      ? null
      : !permissions.connected
        ? m(msg("Reconnect to save changes."))
        : !canWrite
          ? m(msg("This device isn't allowed to change source control on this environment."))
          : params.field === "comment"
            ? m(msg("You can't edit this comment."))
            : m(
                msg(
                  "You can't edit this {term, select, mr {merge request} cr {change request} other {pull request}}.",
                  { term: changeRequestTermKind(changeRequestTerm(pr.provider)) },
                ),
              );
  const unchanged = draft === null || draft === original;
  const invalid = params.field === "title" && value.trim() === "";
  const save = () => {
    if (!allowed || unchanged || invalid || inFlight.current) return;
    inFlight.current = true;
    dismissKeyboard();
    setBusy(true);
    setError(null);
    void (
      params.field === "comment"
        ? runAtomCommand(
            appAtomRegistry,
            pullRequests.updateComment,
            {
              ...target,
              input: {
                ...target.input,
                commentId: params.comment.id,
                kind: params.comment.kind,
                body: value,
              },
            },
            { reportFailure: false },
          )
        : runAtomCommand(
            appAtomRegistry,
            pullRequests.update,
            {
              ...target,
              input: {
                ...target.input,
                ...(params.field === "title" ? { title: value.trim() } : { body: value }),
              },
            },
            { reportFailure: false },
          )
    ).then((result) => {
      inFlight.current = false;
      setBusy(false);
      const failure = commandError(result);
      if (failure !== null) {
        setError(failure);
        return;
      }
      if (params.field === "comment") appAtomRegistry.refresh(pullRequests.activity(target));
      else appAtomRegistry.refresh(pullRequests.detail(target));
      navigation.goBack();
    });
  };
  const loadError =
    detailResult._tag === "Failure" && pr === null ? formatQueryError(detailResult.cause) : null;
  const title =
    params.field === "title"
      ? m(msg("Edit title"))
      : params.field === "body"
        ? m(msg("Edit description"))
        : m(msg("Edit comment"));
  return (
    <ScrollView style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: title, subtitle: `#${params.number} · ${params.repository}` }}
      />
      <ScrollViewContent
        layout={{ paddingTop: 16, paddingBottom: 24, paddingLeft: 16, paddingRight: 16, gap: 12 }}
      >
        <PullRequestCompletionSuggestions completions={completions} />
        <View
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
        >
          {original === null ? (
            <View layout={{ height: params.field === "title" ? 44 : 192 }} />
          ) : (
            // Keyed so the host's copy fills the field once it loads.
            <TextInput
              key="loaded"
              {...completions.inputProps}
              multiline={params.field !== "title"}
              defaultValue={value}
              placeholder={
                params.field === "title"
                  ? m(msg("Title", { $context: "field placeholder" }))
                  : m(msg("Write in Markdown…"))
              }
              layout={
                params.field === "title"
                  ? { height: 44 }
                  : { height: undefined, minHeight: 192, maxHeight: 420 }
              }
            />
          )}
        </View>
        <PrimaryButton
          label={busy ? m(msg("Saving…")) : m(msg("Save"))}
          enabled={allowed && !unchanged && !invalid && original !== null && !busy}
          onPress={save}
        />
        {readOnlyReason === null ? null : (
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {readOnlyReason}
          </Text>
        )}
        <ErrorText message={error ?? loadError} />
      </ScrollViewContent>
    </ScrollView>
  );
}
