import { useAtomValue } from "@effect/atom-react";
import { isPullRequestEditValueValid } from "@t3tools/client-runtime/pull-request-editing";
import {
  clearPullRequestDescriptionEditsEnvironment,
  finishPullRequestDescriptionSave,
  pullRequestDescriptionEditAtom,
} from "@t3tools/client-runtime/state/pull-requests";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, select } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { clearWhenEnvironmentRemoved } from "../../connection/environmentOwnedData.ts";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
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

clearWhenEnvironmentRemoved((environmentId) =>
  clearPullRequestDescriptionEditsEnvironment(appAtomRegistry, environmentId),
);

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
  const [typed, setTyped] = useState<string | null>(null);
  // A description outlives the sheet: swiping it away or going back keeps what was typed.
  const editAtom = pullRequestDescriptionEditAtom(params.environmentId, pr?.url ?? "");
  const edit = useAtomValue(editAtom);
  const closed = useRef(false);
  const draft = params.field === "body" ? (edit?.text ?? null) : typed;
  const setDraft = (text: string) => {
    if (params.field !== "body") return setTyped(text);
    // The keyboard can deliver a correction after Save or Discard, which must not bring it back.
    if (closed.current || (edit === null && text === original)) return;
    appAtomRegistry.set(editAtom, { text, saving: appAtomRegistry.get(editAtom)?.saving ?? false });
  };
  const value = draft ?? original ?? "";
  // Titles take no mentions or references, as in apps/mobile.
  const completions = usePullRequestCompletions({
    environmentId: params.environmentId,
    projectId: params.projectId,
    support: params.field === "title" ? null : (pr?.capabilities ?? null),
    onChangeText: setDraft,
  });
  const [sending, setBusy] = useState(false);
  const busy = sending || (params.field === "body" && edit?.saving === true);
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
                msg`You can't edit this ${select({ term: changeRequestTermKind(changeRequestTerm(pr.provider)) }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
              );
  const unchanged = draft === null || draft === original;
  const invalid = !isPullRequestEditValueValid(params.field, value);
  const save = () => {
    if (!allowed || unchanged || invalid || busy || inFlight.current) return;
    inFlight.current = true;
    if (params.field === "body") appAtomRegistry.set(editAtom, { text: value, saving: true });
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
      if (params.field === "body") {
        finishPullRequestDescriptionSave(
          appAtomRegistry,
          editAtom,
          value,
          result._tag === "Success",
        );
      }
      const failure = commandError(result);
      if (failure !== null) {
        setError(failure);
        return;
      }
      if (params.field === "comment") appAtomRegistry.refresh(pullRequests.activity(target));
      else appAtomRegistry.refresh(pullRequests.detail(target));
      // Text typed while this save ran is still unsaved, so leave it on screen.
      const newer = params.field === "body" && appAtomRegistry.get(editAtom) !== null;
      if (!newer && navigation.isFocused()) {
        closed.current = true;
        navigation.goBack();
      }
    });
  };
  const discard = () => {
    closed.current = true;
    appAtomRegistry.set(editAtom, null);
    navigation.goBack();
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
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: title, subtitle: `#${params.number} · ${params.repository}` }}
      />
      <ScrollPage
        lazy
        gap={12}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={16}
        background={theme.screen}
      >
        <PullRequestCompletionSuggestions key="completions" completions={completions} />
        <View
          key="input"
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
                  ? m(msg({ context: "field placeholder" })`Title`)
                  : m(msg("Write in Markdown…"))
              }
              layout={
                params.field === "title"
                  ? { height: 44 }
                  : {
                      height: undefined,
                      minHeight: 192,
                      // Leaves room for Save and Discard changes on the half-height sheet.
                      maxHeight: params.field === "body" ? 340 : 420,
                    }
              }
            />
          )}
        </View>
        <PrimaryButton
          key="save"
          label={busy ? m(msg("Saving…")) : m(msg("Save"))}
          enabled={allowed && !unchanged && !invalid && original !== null && !busy}
          onPress={save}
        />
        {params.field === "body" && !unchanged && !busy ? (
          <PrimaryButton
            key="discard"
            tone="secondary"
            label={m(msg("Discard changes"))}
            enabled
            onPress={discard}
          />
        ) : null}
        {readOnlyReason === null ? null : (
          <Text key="readonly" fontSize={12} color={theme.secondary} numberOfLines={0}>
            {readOnlyReason}
          </Text>
        )}
        <ErrorText key="error" message={error ?? loadError} />
      </ScrollPage>
    </View>
  );
}
