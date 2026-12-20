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
import { prompt, promptSecret, showAlert } from "../../ui/uikit.ts";

const EXAMPLE_KEY_NAME = "API_KEY";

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
  // A plain field beside the masked one reads to iOS as a login, which offers to save the key as
  // a password, so the name is asked for in a second prompt.
  const typed = await promptSecret({
    title: mNow(msg("Add a secret")),
    message: secretRequestPrivacyNote({ delivery: "file" }, mNow),
    placeholder: mNow(msg("Paste the secret")),
    confirmText: mNow(msg("Next")),
  });
  const value = typed?.trim() ?? "";
  if (value === "") return null;
  const name =
    (
      await prompt({
        title: mNow(msg("Name this secret")),
        message: mNow(msg("The agent sees this name, never the value.")),
        placeholder: EXAMPLE_KEY_NAME,
        initialValue: detectPastedSecret(value)?.name ?? "",
        confirmText: mNow(msg("Add to message")),
      })
    )?.trim() ?? null;
  if (name === null) return null;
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
