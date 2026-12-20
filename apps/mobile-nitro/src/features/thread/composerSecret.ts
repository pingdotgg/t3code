import {
  pastedSecretReference,
  pastedSecretReferenceFiles,
  type pastedSecretsInEdit,
} from "@t3tools/client-runtime/secret-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m as mNow } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";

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
