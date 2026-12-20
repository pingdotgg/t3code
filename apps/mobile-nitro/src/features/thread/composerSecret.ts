import {
  detectPastedSecret,
  pastedSecretNameProblem,
  pastedSecretReference,
  pastedSecretReferenceFiles,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m as mNow } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { promptSecrets, showAlert } from "../../ui/uikit.ts";

/**
 * apps/mobile's add-secret sheet as a native secure alert (no inline field: the renderer's
 * TextInput cannot mask). The value goes straight to the RPC and is dropped; resolves the
 * reference the message carries instead, or null when cancelled or not saved.
 */
export async function promptComposerSecret(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draft: string;
}): Promise<string | null> {
  const typed = await promptSecrets({
    title: mNow(msg("Add a secret")),
    message: secretRequestPrivacyNote({ delivery: "file" }, mNow),
    fields: [
      {
        label: mNow(msg("Paste the secret")),
        placeholder: mNow(msg("Paste the secret")),
        secure: true,
      },
      {
        label: mNow(msg({ context: "the secret's variable name" })`Name`),
        // An alert's fields have no labels of their own.
        placeholder: mNow(msg("Name, such as API_KEY")),
        secure: false,
      },
    ],
    confirmText: mNow(msg("Add to message")),
  });
  const value = typed?.[0]?.trim() ?? "";
  if (value === "") return null;
  const name = typed?.[1]?.trim() || detectPastedSecret(value)?.name || "";
  const taken = pastedSecretReferenceFiles(input.draft).map((ref) => ref.name);
  const problem = name === "" ? "invalid" : pastedSecretNameProblem(name, taken);
  if (problem !== null) {
    void showAlert(
      mNow(msg("Could not add the secret")),
      problem === "taken"
        ? mNow(msg("This message already has a key with that name."))
        : mNow(msg("Use letters, digits and underscores, starting with a letter or underscore.")),
    );
    return null;
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.storePastedSecret,
    { environmentId: input.environmentId, input: { threadId: input.threadId, value } },
    // Failure causes can contain the key.
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") return pastedSecretReference(name, result.value.file);
  if (!isAtomCommandInterrupted(result)) {
    void showAlert(
      mNow(msg("Could not add the secret")),
      mNow(msg("Could not save the secret. Try again.")),
    );
  }
  return null;
}
