import { useAtomValue } from "@effect/atom-react";
import { appendIssueEditorTranscript } from "@t3tools/client-runtime/issue-editor";
import type { IssueRichTextEditorHandle } from "@t3tools/client-runtime/issue-editor-web-view";
import {
  beginIssueCommentPost,
  editIssueCommentDraft,
  finishIssueCommentPost,
  issueCommentDraftAtom,
} from "@t3tools/client-runtime/state/issues";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId, IssueCommentAudience } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { useDictation } from "../thread/dictation.ts";
import { IssueCommentAudienceMenu } from "./IssueCommentAudienceMenu.tsx";
import { IssueRichTextEditor } from "./IssueRichTextEditor.tsx";

export function IssueRichCommentComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly issueUrl: string;
  readonly issueLabel: string;
  readonly blocked: string | null;
  readonly audiences: boolean;
  readonly bottomInset: number;
  readonly onSend: (body: string, audience?: IssueCommentAudience) => Promise<string | null>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const sides = useSafeArea("left", "right");
  const atom = issueCommentDraftAtom(props.environmentId, props.issueUrl, "html");
  const { body, audience, posting } = useAtomValue(atom);
  const editor = useRef<IssueRichTextEditorHandle>(null);
  const [empty, setEmpty] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const ownerKey = JSON.stringify(["issue-comment", props.environmentId, props.issueUrl]);
  const dictation = useDictation({
    ownerKey,
    label: props.issueLabel,
    read: () => ({ ownerKey, text: "", selection: { start: 0, end: 0 } }),
    commit: (text) => {
      if (editor.current && props.blocked === null) {
        editor.current.insert(text);
      } else {
        const current = appAtomRegistry.get(atom);
        editIssueCommentDraft(appAtomRegistry, atom, {
          body: appendIssueEditorTranscript(current.body, text),
        });
      }
    },
  });
  const dictating = voiceInputBlocksSubmission(dictation.state);
  const disabled = props.blocked !== null || posting;
  const locked = disabled || dictating;
  const submit = async (html: string, submittedAudience: IssueCommentAudience | undefined) => {
    if (locked) return;
    const pending = beginIssueCommentPost(appAtomRegistry, atom, html, submittedAudience);
    if (pending === null) return;
    setError(null);
    const failure = await props.onSend(
      pending.body,
      props.audiences ? pending.audience : undefined,
    );
    finishIssueCommentPost(appAtomRegistry, atom, pending, failure === null);
    if (failure !== null) {
      setError(failure);
      return;
    }
    if (editor.current) {
      editor.current.clearIfUnchanged(pending.body);
      dismissKeyboard();
    }
  };

  return (
    <View
      layout={{
        position: "absolute",
        left: sides.left + 12,
        right: sides.right + 12,
        bottom: props.bottomInset + 8,
        padding: 6,
        gap: 4,
        borderWidth: 1,
      }}
      style={{
        background:
          props.audiences && audience === "internal"
            ? theme.warningBackground
            : theme.composerSurface,
        borderColor: theme.composerBorder,
        cornerRadius: 18,
      }}
    >
      {(props.blocked ?? error ?? dictation.state.error) ? (
        <Text fontSize={13} color={theme.danger} numberOfLines={0} layout={{ padding: 6 }}>
          {props.blocked ?? error ?? dictation.state.error ?? ""}
        </Text>
      ) : null}
      <IssueRichTextEditor
        initialHtml={body}
        label={m(msg`Add a comment`)}
        placeholder={m(msg`Leave a comment`)}
        compact
        disabled={disabled}
        readOnly={dictating}
        audience={props.audiences ? audience : undefined}
        editorRef={editor}
        onChange={(change) => {
          if (change !== null) editIssueCommentDraft(appAtomRegistry, atom, { body: change.html });
          setEmpty(change?.empty ?? true);
        }}
        onSubmit={(draft, _revision, submission) => {
          if (draft.empty) return;
          const selected = submission.audience;
          if (
            props.audiences &&
            (selected === undefined || (!submission.fromButton && selected !== audience))
          )
            return;
          void submit(draft.html, selected);
        }}
      />
      <View
        layout={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6 }}
      >
        {props.audiences ? (
          <View layout={{ flex: 1, minWidth: 0 }}>
            <IssueCommentAudienceMenu
              audience={audience}
              onSelect={(next) => editIssueCommentDraft(appAtomRegistry, atom, { audience: next })}
              disabled={locked}
            />
          </View>
        ) : null}
        {dictating ? (
          <>
            <ComposerButton label={m(msg`Cancel dictation`)} onPress={dictation.cancel} />
            <ComposerButton
              label={m(msg`Finish dictation`)}
              onPress={dictation.stop}
              disabled={dictation.state.phase !== "recording"}
            />
          </>
        ) : dictation.isAvailable ? (
          <ComposerButton
            label={m(msg`Start dictation`)}
            disabled={disabled}
            onPress={dictation.start}
          />
        ) : null}
        <ComposerButton
          label={
            posting
              ? m(msg`Posting comment`)
              : m(msg({ context: "verb, posts the comment" })`Comment`)
          }
          onPress={() => editor.current?.submit(props.audiences ? audience : undefined)}
          disabled={locked || empty}
          primary
        />
      </View>
    </View>
  );
}

function ComposerButton(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly primary?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 10, paddingRight: 10 }}
      style={
        props.primary
          ? { background: props.disabled ? theme.groupedCard : theme.primary, cornerRadius: 16 }
          : undefined
      }
    >
      <Text
        fontSize={13}
        fontWeight="semibold"
        color={
          props.disabled
            ? theme.tertiary
            : props.primary
              ? theme.primaryForeground
              : theme.foreground
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
