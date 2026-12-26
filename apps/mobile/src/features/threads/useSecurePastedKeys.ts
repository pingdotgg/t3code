import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  type DetectedPaste,
  type PasteChoice,
  pastedSecretReference,
  pastedSecretReferenceFiles,
  pastedSecretsInEdit,
  resolveNativeTextPaste,
  uniquePastedSecretName,
} from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useRef } from "react";

import * as Dialog from "../../components/ui/Dialog";
import type { ComposerTextPaste } from "../../native/T3ComposerEditor.types";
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
 * Web's pasted-key chips for a native editor: `onEdit` offers to save keys a short paste already
 * put in the draft, `beforePaste` those in a paste the editor intercepted.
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

  const store = async (paste: DetectedPaste, draft: string, signal: AbortSignal) => {
    const taken = new Set(pastedSecretReferenceFiles(draft).map((ref) => ref.name));
    const references: string[] = [];
    let failed = false;
    // Holds sends and edits until the references are in, as a context import does; leaving or
    // discarding the draft aborts the operation so a late result stays out of it.
    setComposerContextImporting(input.draftKey, true);
    const storeAll = async () => {
      for (const secret of paste.secrets) {
        if (signal.aborted) break;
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
    await storeAll().finally(() => setComposerContextImporting(input.draftKey, false));
    if (failed && !signal.aborted) {
      Dialog.alert(
        gt`Could not save the secret. Try again.`,
        gt`The key was taken out of your draft. Paste it again to retry.`,
      );
    }
    return references;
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
    const operation = startComposerDraftOperation(draftKey);
    const references = await store(paste, removed, operation.signal).finally(operation.finish);
    if (operation.signal.aborted) return;
    if (references.length > 0) {
      const prefix = leadingBoundary(removed, caret);
      insertComposerDraftText(draftKey, `${prefix}${references.join(" ")} `, {
        text: removed,
        start: caret,
        end: caret,
      });
    }
  };

  /** Call after each editor change with the draft text before and after it. */
  const onEdit = (previous: string, next: string) => {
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
    const done = () => {
      offering.current = false;
    };
    void confirm(paste)
      .then(async (choice) => {
        if (choice === "private") await secure(paste, next);
      })
      .finally(done);
  };

  const confirm = (paste: DetectedPaste) => {
    const names = paste.secrets.map((secret) => secret.name).join(", ");
    const single = paste.secrets.length === 1;
    return new Promise<PasteChoice>((resolve) => {
      Dialog.alert(
        single ? gt`Save this key privately?` : gt`Save these keys privately?`,
        single
          ? gt`${{ names }} looks like an API key. Save it to a private file and the chat shows only its name. The agent's commands can read it for 24 hours.`
          : gt`${{ names }} look like API keys. Save them to private files and the chat shows only their names. The agent's commands can read them for 24 hours.`,
        [
          { text: gt`Paste as text`, style: "cancel", onPress: () => resolve("plain") },
          { text: gt`Save privately`, onPress: () => resolve("private") },
        ],
        { cancelable: true, onDismiss: () => resolve("dismiss") },
      );
    });
  };

  const beforePaste = async (clipboard: ComposerTextPaste) => {
    if (offering.current) return null;
    if (!input.canStore && !input.canFill) return clipboard;
    const operation = startComposerDraftOperation(input.draftKey);
    const isCurrent = () =>
      !operation.signal.aborted &&
      getComposerDraftSnapshot(input.draftKey).text === clipboard.value;
    return resolveNativeTextPaste({
      clipboard,
      canStore: input.canStore,
      fillPending: (value) =>
        input.canFill && fillPendingSecretRequest(input.environmentId, input.threadId, value),
      confirm: (paste) => {
        offering.current = true;
        return confirm(paste);
      },
      store: (paste) => store(paste, clipboard.value, operation.signal),
      isCurrent,
    }).finally(() => {
      offering.current = false;
      operation.finish();
    });
  };

  return { onEdit, beforePaste };
}
