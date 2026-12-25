import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  pastedSecretReference,
  pastedSecretReferenceFiles,
  pastedSecretsInEdit,
  uniquePastedSecretName,
} from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import {
  getComposerDraftSnapshot,
  insertComposerDraftText,
  setComposerContextImporting,
} from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";
import { fillPendingSecretRequest } from "./SecretRequestCard";

type Paste = NonNullable<ReturnType<typeof pastedSecretsInEdit>>;

/**
 * Web's pasted-key chips for a native editor that reports short pastes only as text changes:
 * an edit that inserts a recognized key offers to save it out of chat in place of the text.
 */
export function useSecurePastedKeys(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftKey: string;
  /** The environment can keep a key out of chat. */
  readonly canStore: boolean;
  /** The user can answer this thread's secret requests. */
  readonly canFill: boolean;
}) {
  const gt = useGT();
  const storeKey = useAtomCommand(serverEnvironment.storePastedSecret, {
    label: "store pasted secret",
    // Failure causes can contain the key.
    reportFailure: false,
    reportDefect: false,
  });
  const offeringRef = useRef(false);
  const [offering, setOffering] = useState(false);
  const changeOffering = (next: boolean) => {
    offeringRef.current = next;
    setOffering(next);
  };

  const secure = async (paste: Paste, pasted: string) => {
    const { draftKey } = input;
    // An image that was still converting can have joined the draft and moved the paste.
    const { text } = getComposerDraftSnapshot(draftKey);
    const inserted = pasted.slice(paste.start, paste.end);
    const start = text === pasted ? paste.start : text.indexOf(inserted);
    if (start < 0) {
      Dialog.alert(gt("Could not save the secret. Try again."));
      return;
    }
    insertComposerDraftText(draftKey, paste.text, { text, start, end: start + inserted.length });
    const caret = start + paste.text.length;
    const removed = getComposerDraftSnapshot(draftKey).text;
    const taken = new Set(pastedSecretReferenceFiles(removed).map((ref) => ref.name));
    const references: string[] = [];
    let failed = false;
    // Holds sends and edits until the references are in, as a context import does; leaving or
    // discarding the draft aborts the operation so a late result stays out of it.
    const operation = startComposerDraftOperation(draftKey);
    setComposerContextImporting(draftKey, true);
    const storeAll = async () => {
      for (const secret of paste.secrets) {
        const result = await storeKey({
          environmentId: input.environmentId,
          input: { threadId: input.threadId, value: secret.value },
        });
        if (result._tag !== "Success") {
          failed = true;
          continue;
        }
        const name = uniquePastedSecretName(secret.name, taken);
        taken.add(name);
        references.push(pastedSecretReference(name, result.value.file));
      }
    };
    await storeAll().finally(() => {
      setComposerContextImporting(draftKey, false);
      operation.finish();
    });
    if (operation.signal.aborted) return;
    if (references.length > 0) {
      const prefix = leadingBoundary(removed, caret);
      insertComposerDraftText(draftKey, `${prefix}${references.join(" ")} `, {
        text: removed,
        start: caret,
        end: caret,
      });
    }
    if (failed) {
      Dialog.alert(
        gt("Could not save the secret. Try again."),
        gt("The key was taken out of your draft. Paste it again to retry."),
      );
    }
  };

  const offer = (previous: string, next: string) => {
    if ((!input.canStore && !input.canFill) || offeringRef.current) return;
    const paste = pastedSecretsInEdit(previous, next);
    if (paste === null) return;
    const [only] = paste.secrets;
    // A lone key answers the agent's pending request, as on web, and leaves the draft as it was.
    if (
      input.canFill &&
      only !== undefined &&
      paste.secrets.length === 1 &&
      paste.text === "" &&
      fillPendingSecretRequest(input.environmentId, input.threadId, only.value)
    ) {
      const { draftKey } = input;
      const pasted = next.slice(paste.start, paste.end);
      // The native editor drops an edit made inside its own change event, so remove it a frame
      // later, finding it again if another edit moved it first.
      requestAnimationFrame(() => {
        const { text } = getComposerDraftSnapshot(draftKey);
        const start = text === next ? paste.start : text.indexOf(pasted);
        if (start < 0) return;
        insertComposerDraftText(draftKey, "", { text, start, end: start + pasted.length });
      });
      return;
    }
    if (!input.canStore) return;
    changeOffering(true);
    const done = () => changeOffering(false);
    const names = paste.secrets.map((secret) => secret.name).join(", ");
    const single = paste.secrets.length === 1;
    void Dialog.confirm({
      title: single ? gt("Save this key privately?") : gt("Save these keys privately?"),
      message: single
        ? gt(
            "{names} looks like an API key. Save it to a private file and the chat shows only its name. The agent's commands can read it for 24 hours.",
            { names },
          )
        : gt(
            "{names} look like API keys. Save them to private files and the chat shows only their names. The agent's commands can read them for 24 hours.",
            { names },
          ),
      cancelText: gt("Paste as text"),
      confirmText: gt("Save privately"),
      onCancel: done,
      onConfirm: () => void secure(paste, next).finally(done),
    });
  };
  return {
    /** Call after each editor change with the draft text before and after it. */
    offer,
    /** A key waits for an answer, so the draft must not be sent. */
    offering,
    /** The same, for a send that started before the render that shows it. */
    isOffering: () => offeringRef.current,
  };
}
