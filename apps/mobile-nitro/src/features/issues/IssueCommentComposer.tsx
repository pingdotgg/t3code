import { useAtomValue } from "@effect/atom-react";
import {
  beginIssueCommentPost,
  editIssueCommentDraft,
  finishIssueCommentPost,
  issueCommentDraftAtom,
} from "@t3tools/client-runtime/state/issues";
import type { EnvironmentId, IssueCommentAudience } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useLayoutEffect, useRef, useState } from "react";
import type { TextInputRef } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { CommentComposerSurface } from "../forge/ForgeUI.tsx";
import { IssueCommentAudienceMenu } from "./IssueCommentAudienceMenu.tsx";

export function IssueCommentComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly issueUrl: string;
  readonly audiences: boolean;
  readonly blocked: string | null;
  readonly bottomInset: number;
  readonly onSend: (body: string, audience?: IssueCommentAudience) => Promise<string | null>;
}) {
  const m = useMessages();
  const draftAtom = issueCommentDraftAtom(props.environmentId, props.issueUrl);
  const { audience, body, posting } = useAtomValue(draftAtom);
  const input = useRef<TextInputRef>(null);
  const [error, setError] = useState<string | null>(null);
  const locked = props.blocked !== null || posting;
  const canSend = !locked && body.trim().length > 0;

  useLayoutEffect(() => {
    // The native editor only reads defaultValue at mount. Sync changes from outside this editor.
    const editor = input.current;
    if (editor !== null && editor.text !== body) editor.setText(body);
  }, [body]);

  const send = async () => {
    if (!canSend) return;
    const pending = beginIssueCommentPost(appAtomRegistry, draftAtom, input.current?.text);
    if (pending === null) return;
    setError(null);
    let failure: string | null;
    try {
      failure = await props.onSend(pending.body, props.audiences ? pending.audience : undefined);
    } catch {
      failure = m(msg`The request failed. Try again.`);
    }
    finishIssueCommentPost(appAtomRegistry, draftAtom, pending, failure === null);
    setError(failure);
    if (failure === null) input.current?.blur();
  };

  return (
    <CommentComposerSurface
      input={input}
      placeholder={m(msg`Leave a comment`)}
      draft={body}
      sending={posting}
      error={props.blocked ?? error}
      bottomInset={props.bottomInset}
      canSend={canSend}
      onSend={() => void send()}
      onBeforeTextChange={locked ? (edit) => edit.text : undefined}
      onTextChanged={(change) => {
        if (!locked) editIssueCommentDraft(appAtomRegistry, draftAtom, { body: change.text });
      }}
      audienceMenu={
        props.audiences ? (
          <IssueCommentAudienceMenu
            audience={audience}
            disabled={locked}
            onSelect={(value) =>
              editIssueCommentDraft(appAtomRegistry, draftAtom, { audience: value })
            }
          />
        ) : null
      }
    />
  );
}
