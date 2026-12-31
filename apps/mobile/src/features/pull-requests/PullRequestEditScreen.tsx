import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isPullRequestEditValueValid } from "@t3tools/client-runtime/pull-request-editing";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import {
  finishPullRequestDescriptionSave,
  pullRequestDescriptionEditAtom,
} from "@t3tools/client-runtime/state/pull-requests";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { PullRequestComment } from "@t3tools/contracts/pullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, useGT, select } from "gt-react-native";
import { useContext, useRef, useState } from "react";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestSheetContent } from "./PullRequestSheetContent";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { usePullRequestPermissions } from "./usePullRequestPermissions";
import { PullRequestCompletionSuggestions } from "./PullRequestCompletionSuggestions";
import { usePullRequestCompletions } from "./usePullRequestCompletions";

export type PullRequestEditParams = PullRequestParams &
  (
    | { readonly field: "title" | "body" }
    | {
        readonly field: "comment";
        /** Carried along because a reply loaded page by page is not in the cached activity. */
        readonly comment: Pick<PullRequestComment, "id" | "body" | "author" | "canEdit"> & {
          readonly kind: "issue-comment" | "review-comment";
        };
      }
  );

export function PullRequestEditScreen({ route }: StaticScreenProps<PullRequestEditParams>) {
  const m = useMessages();
  const params = route.params;
  const navigation = useNavigation();
  const target = pullRequestTarget(params);
  const detail = useEnvironmentQuery(composerPullRequests.detail(target));
  const pr = detail.data;
  const permissions = usePullRequestPermissions(params, pr);
  const gt = useGT();
  const update = useAtomCommand(composerPullRequests.update, { reportFailure: false });
  const updateComment = useAtomCommand(composerPullRequests.updateComment, {
    reportFailure: false,
  });
  const term = changeRequestTermKind(sourceControlClients.get(pr?.provider).changeRequest);
  const original =
    params.field === "comment"
      ? params.comment.body
      : params.field === "title"
        ? (pr?.title ?? null)
        : (pr?.body ?? null);
  const [typed, setTyped] = useState<string | null>(null);
  const registry = useContext(RegistryContext);
  // A description outlives the sheet: swiping it away or going back keeps what was typed.
  const editAtom = pullRequestDescriptionEditAtom(target.environmentId, pr?.url ?? "");
  const edit = useAtomValue(editAtom);
  const closed = useRef(false);
  const draft = params.field === "body" ? (edit?.text ?? null) : typed;
  const setDraft = (text: string) => {
    if (params.field !== "body") return setTyped(text);
    // The keyboard can deliver a correction after Save or Cancel, which must not bring it back.
    if (closed.current || (edit === null && text === original)) return;
    registry.set(editAtom, { text, saving: registry.get(editAtom)?.saving ?? false });
  };
  const value = draft ?? original ?? "";
  const completions = usePullRequestCompletions({
    environmentId: params.environmentId,
    projectId: params.projectId,
    value: value,
    onChangeValue: setDraft,
    support: params.field === "title" ? null : (pr?.capabilities ?? null),
  });
  const [sending, setBusy] = useState(false);
  const busy = sending || (params.field === "body" && edit?.saving === true);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const allowed =
    params.field === "comment"
      ? permissions.canEditComment(params.comment)
      : permissions.canEditChangeRequest;
  const canWrite = useAtomValue(
    (params.field === "comment"
      ? composerPullRequests.updateComment
      : composerPullRequests.update
    ).permissionAtom(target.environmentId),
  );
  // Name the first thing in the way, so the notice says what would actually fix it.
  const readOnlyReason =
    !pr || allowed
      ? null
      : !permissions.connected
        ? gt`Reconnect to save changes.`
        : !canWrite
          ? gt`This device isn't allowed to change source control on this environment.`
          : params.field === "comment"
            ? gt`You can't edit this comment.`
            : gt`You can't edit this ${select(
                { term },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )}.`;
  const unchanged = draft === null || draft === original;
  const invalid = !isPullRequestEditValueValid(params.field, value);
  const save = async () => {
    if (!allowed || unchanged || invalid || busy || inFlight.current) return;
    inFlight.current = true;
    if (params.field === "body") registry.set(editAtom, { text: value, saving: true });
    setBusy(true);
    setError(null);
    const result =
      params.field === "comment"
        ? await updateComment({
            ...target,
            input: {
              ...target.input,
              commentId: params.comment.id,
              kind: params.comment.kind,
              body: value,
            },
          })
        : await update({
            ...target,
            input: {
              ...target.input,
              ...(params.field === "title" ? { title: value.trim() } : { body: value }),
            },
          });
    inFlight.current = false;
    setBusy(false);
    if (params.field === "body") {
      finishPullRequestDescriptionSave(registry, editAtom, value, AsyncResult.isSuccess(result));
    }
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : gt`The provider refused the change.`,
      );
      return;
    }
    // updateComment refreshes the activity on its own; a title or body lives on the detail.
    if (params.field !== "comment") detail.refresh();
    if (navigation.isFocused()) {
      closed.current = true;
      navigation.goBack();
    }
  };
  const title =
    params.field === "title"
      ? gt`Edit title`
      : params.field === "body"
        ? gt`Edit description`
        : gt`Edit comment`;
  return (
    <PullRequestSheetContent
      busy={busy}
      onCancel={() => {
        closed.current = true;
        if (params.field === "body") registry.set(editAtom, null);
      }}
      title={title}
      subtitle={`#${params.number} · ${params.repository}`}
      footer={
        <Button
          fullWidth
          tone="contrast"
          label={busy ? gt`Saving…` : gt`Save`}
          loading={busy}
          disabled={!allowed || unchanged || invalid || original === null}
          onPress={() => void save()}
        />
      }
    >
      <PullRequestCompletionSuggestions completions={completions} />
      <TextInput
        multiline={params.field !== "title"}
        selection={completions.selection}
        onSelectionChange={completions.onSelectionChange}
        onBlur={completions.onBlur}
        editable={!busy && original !== null}
        autoFocus
        accessibilityLabel={
          params.field === "title"
            ? gt`${select(
                { term },
                {
                  mr: "Merge request",
                  cr: "Change request",
                  other: "Pull request",
                },
              )} title`
            : params.field === "body"
              ? gt`${select(
                  { term },
                  {
                    mr: "Merge request",
                    cr: "Change request",
                    other: "Pull request",
                  },
                )} description`
              : gt({ context: "noun, field label" })`Comment`
        }
        placeholder={
          params.field === "title"
            ? gt({ context: "field placeholder" })`Title`
            : gt`Write in Markdown…`
        }
        placeholderTextColorClassName="accent-foreground-muted"
        maxLength={params.field === "title" ? 1024 : 65536}
        value={value}
        onChangeText={setDraft}
        returnKeyType={params.field === "title" ? "done" : undefined}
        onSubmitEditing={params.field === "title" ? () => void save() : undefined}
        className={
          params.field === "title"
            ? "min-h-12 rounded-[20px] bg-grouped-card px-4 text-base text-foreground"
            : "min-h-48 rounded-[20px] bg-grouped-card p-4 text-base text-foreground"
        }
        style={params.field === "title" ? undefined : { textAlignVertical: "top" }}
      />
      {readOnlyReason ? (
        <Text className="text-xs text-foreground-muted">{readOnlyReason}</Text>
      ) : null}
      {error || detail.error ? (
        <Text selectable className="text-sm text-danger-foreground">
          {error ?? detail.error}
        </Text>
      ) : null}
    </PullRequestSheetContent>
  );
}
