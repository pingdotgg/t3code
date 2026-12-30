import {
  type DetectedPaste,
  type PasteChoice,
  pastedSecretReference,
  pastedSecretReferenceFiles,
  uniquePastedSecretName,
} from "@t3tools/client-runtime/secret-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { m as mNow } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";

/** Web's pasted-key prompt: whether to save the keys one edit inserted instead of sending them. */
export async function confirmSecurePaste(paste: DetectedPaste): Promise<PasteChoice> {
  const names = paste.secrets.map((secret) => secret.name).join(", ");
  const single = paste.secrets.length === 1;
  const choice = await showAlert(
    single ? mNow(msg("Save this key privately?")) : mNow(msg("Save these keys privately?")),
    single
      ? mNow(
          msg`${{ names }} looks like an API key. Save it to a private file and the chat shows only its name. The agent's commands can read it for 24 hours.`,
        )
      : mNow(
          msg`${{ names }} look like API keys. Save them to private files and the chat shows only their names. The agent's commands can read them for 24 hours.`,
        ),
    [
      { title: mNow(msg("Paste as text")), style: "cancel" },
      { title: mNow(msg("Save privately")) },
    ],
  );
  if (choice === 1) return "private";
  return choice === 0 ? "plain" : "dismiss";
}

/** Saves each key out of chat and resolves the references that stand in for the saved ones. */
export async function storePastedKeys(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly paste: DetectedPaste;
  /** The draft once the keys came out, whose reference names must not repeat. */
  readonly draft: string;
}): Promise<ReadonlyArray<string>> {
  const taken = new Set(pastedSecretReferenceFiles(input.draft).map((ref) => ref.name));
  const references: string[] = [];
  let failed = false;
  for (const secret of input.paste.secrets) {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.storePastedSecret,
      {
        environmentId: input.environmentId,
        input: { threadId: input.threadId, value: secret.value },
      },
      // Failure causes can contain the key.
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag !== "Success") {
      failed = true;
      continue;
    }
    const name = uniquePastedSecretName(secret.name, taken);
    taken.add(name);
    references.push(pastedSecretReference(name, result.value.file));
  }
  if (failed) {
    void showAlert(
      mNow(msg("Could not save the secret. Try again.")),
      mNow(msg("The key was taken out of your draft. Paste it again to retry.")),
    );
  }
  return references;
}
