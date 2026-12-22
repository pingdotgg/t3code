import {
  detectPastedSecrets,
  pastedSecretReference,
  pastedSecretReferenceFiles,
  pastedSecretsInEdit,
  uniquePastedSecretName,
} from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef } from "react";

import * as Dialog from "../../components/ui/Dialog";
import type { ComposerTextPaste } from "../../native/T3ComposerEditor.types";
import { serverEnvironment } from "../../state/server";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import {
  captureComposerDraftInsertion,
  type ComposerDraftInsertion,
  getComposerDraftSnapshot,
  insertComposerDraftText,
  setComposerContextImporting,
} from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";
import { fillPendingSecretRequest } from "./SecretRequestCard";

type Paste = NonNullable<ReturnType<typeof pastedSecretsInEdit>>;

/**
 * Web's pasted-key chips for a native editor that reports short pastes only as text changes and
 * hands long ones over: a recognized key in either is offered to be saved out of chat.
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
  const offering = useRef(false);

  /** Saves the keys and puts their references at `target`. False when a key was not saved. */
  const saveKeys = async (secrets: Paste["secrets"], target: ComposerDraftInsertion) => {
    const { draftKey } = input;
    const taken = new Set(pastedSecretReferenceFiles(target.text).map((ref) => ref.name));
    const references: string[] = [];
    let failed = false;
    // Holds sends and edits until the references are in, as a context import does; leaving or
    // discarding the draft aborts the operation so a late result stays out of it.
    const operation = startComposerDraftOperation(draftKey);
    setComposerContextImporting(draftKey, true);
    const storeAll = async () => {
      for (const secret of secrets) {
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
    if (operation.signal.aborted) return false;
    if (references.length > 0) {
      const before = target.text[target.start - 1];
      const prefix = before !== undefined && !/\s/u.test(before) ? " " : "";
      insertComposerDraftText(draftKey, `${prefix}${references.join(" ")} `, target);
    }
    if (failed) {
      Dialog.alert(
        gt`Could not save the secret. Try again.`,
        gt`The key was taken out of your draft. Paste it again to retry.`,
      );
    }
    return !failed;
  };

  const secure = async (paste: Paste, pasted: string) => {
    const { draftKey } = input;
    // The dialog is modal, so a changed draft means the paste is no longer where it landed.
    if (getComposerDraftSnapshot(draftKey).text !== pasted) return;
    insertComposerDraftText(draftKey, paste.text, {
      text: pasted,
      start: paste.start,
      end: paste.end,
    });
    const caret = paste.start + paste.text.length;
    const removed = getComposerDraftSnapshot(draftKey).text;
    await saveKeys(paste.secrets, { text: removed, start: caret, end: caret });
  };

  const confirmSave = async (secrets: Paste["secrets"]) => {
    const names = secrets.map((secret) => secret.name).join(", ");
    const single = secrets.length === 1;
    return new Promise<boolean>((resolve) => {
      void Dialog.confirm({
        title: single ? gt`Save this key privately?` : gt`Save these keys privately?`,
        message: single
          ? gt`${{ names }} looks like an API key. Save it to a private file and the chat shows only its name. The agent's commands can read it for 24 hours.`
          : gt`${{ names }} look like API keys. Save them to private files and the chat shows only their names. The agent's commands can read them for 24 hours.`,
        cancelText: gt`Paste as text`,
        confirmText: gt`Save privately`,
        onCancel: () => resolve(false),
        onConfirm: () => resolve(true),
      });
    });
  };

  /** Call after each editor change with the draft text before and after it. */
  const offerForEdit = (previous: string, next: string) => {
    if ((!input.canStore && !input.canFill) || offering.current) return;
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
    offering.current = true;
    void confirmSave(paste.secrets)
      .then((confirmed) => (confirmed ? secure(paste, next) : undefined))
      .finally(() => {
        offering.current = false;
      });
  };

  /**
   * Call with a paste the editor handed over instead of inserting. Null when it holds no key to
   * offer. Otherwise `deliver` gets the paste once the user has chosen, without any saved keys,
   * and the promise tells whether everything reached the draft.
   */
  const offerForPaste = (
    paste: ComposerTextPaste,
    deliver: (paste: ComposerTextPaste) => Promise<boolean>,
  ): Promise<boolean> | null => {
    if ((!input.canStore && !input.canFill) || offering.current) return null;
    const found = detectPastedSecrets(paste.text);
    if (found === null) return null;
    const [only] = found.secrets;
    if (
      input.canFill &&
      only !== undefined &&
      found.secrets.length === 1 &&
      found.text === "" &&
      fillPendingSecretRequest(input.environmentId, input.threadId, only.value)
    ) {
      return Promise.resolve(true);
    }
    if (!input.canStore) return null;
    offering.current = true;
    // Dictation can change the draft behind the dialog; the paste then goes to the caret.
    const landing = () =>
      captureComposerDraftInsertion(
        input.draftKey,
        getComposerDraftSnapshot(input.draftKey).text === paste.value ? paste.selection : undefined,
      );
    const deliverText = (text: string) => {
      const { text: value, start, end } = landing();
      return deliver({ ...paste, text, value, selection: { start, end } });
    };
    const save = async () => {
      if (!(await confirmSave(found.secrets))) return deliverText(paste.text);
      if (found.text === "") return saveKeys(found.secrets, landing());
      // The rest goes in first, so leaving the draft while the keys save cannot lose it.
      if (!(await deliverText(found.text))) return false;
      return saveKeys(found.secrets, captureComposerDraftInsertion(input.draftKey));
    };
    return save().finally(() => {
      offering.current = false;
    });
  };

  return { offerForEdit, offerForPaste };
}
