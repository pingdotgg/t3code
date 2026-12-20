import {
  detectPastedSecret,
  pastedSecretNameProblem,
  pastedSecretReference,
  pastedSecretReferenceFiles,
  type pastedSecretsInEdit,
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

/**
 * Web's pasted-key chips for an editor that reports short pastes only as text changes: asks to
 * save the keys one edit inserted, and resolves the draft with them replaced by references, or
 * null to leave the paste as typed.
 */
export async function securePastedKeys(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly paste: NonNullable<ReturnType<typeof pastedSecretsInEdit>>;
  readonly pasted: string;
}): Promise<{ readonly text: string; readonly caret: number } | null> {
  const { paste, pasted } = input;
  const names = paste.secrets.map((secret) => secret.name).join(", ");
  const choice = await showAlert(
    paste.secrets.length === 1
      ? mNow(msg("Keep this key out of chat?"))
      : mNow(msg("Keep these keys out of chat?")),
    `${mNow(msg`This looks like ${{ names }}.`)} ${secretRequestPrivacyNote({ delivery: "file" }, mNow)}`,
    [
      { title: mNow(msg("Paste as text")), style: "cancel" },
      { title: mNow(msg("Keep out of chat")) },
    ],
  );
  if (choice !== 1) return null;
  const before = pasted.slice(0, paste.start) + paste.text;
  const after = pasted.slice(paste.end);
  const taken = new Set(pastedSecretReferenceFiles(before + after).map((ref) => ref.name));
  const references: string[] = [];
  let failed = false;
  for (const secret of paste.secrets) {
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
    let name = secret.name;
    for (let suffix = 2; taken.has(name); suffix += 1) name = `${secret.name}_${suffix}`;
    taken.add(name);
    references.push(pastedSecretReference(name, result.value.file));
  }
  if (failed) {
    void showAlert(
      mNow(msg("Could not save the secret. Try again.")),
      mNow(msg("The key was taken out of your draft. Paste it again to retry.")),
    );
  }
  const last = before[before.length - 1];
  const inserted =
    references.length === 0
      ? ""
      : `${last !== undefined && !/\s/u.test(last) ? " " : ""}${references.join(" ")} `;
  return { text: before + inserted + after, caret: before.length + inserted.length };
}
