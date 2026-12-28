import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import {
  END_TO_END_ENCRYPTION_DOCS_URL,
  type GuestLinksEncryptionSwitch,
} from "@t3tools/client-runtime/guest-links-encryption";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";

/** Why the host's encryption key blocks the connection, as a title, or null when it doesn't. */
export function hostKeyProblem(
  connection: EnvironmentConnectionPresentation,
  environment: string,
  resolve: MessageResolver,
): string | null {
  if (connection.offeredHostKey) {
    return resolve(msg`${{ environment }}'s encryption key changed`);
  }
  return connection.hostKeyUnverified
    ? resolve(msg`Could not verify ${{ environment }}'s encryption key`)
    : null;
}

/** Shows the changed key's fingerprint, and trusts the key only when the user says so. */
export async function reviewHostKey(
  environmentId: EnvironmentId,
  environment: string,
  offered: NonNullable<EnvironmentConnectionPresentation["offeredHostKey"]>,
): Promise<void> {
  const { fingerprint, pin } = offered;
  const trusted = await confirmAlert({
    title: m(msg`${{ environment }}'s encryption key changed`),
    message: m(
      msg`Trust the new key only if ${{ environment }} shows ${{ fingerprint }} under Sharing & access.`,
    ),
    confirmTitle: m(msg("Trust new identity")),
  });
  if (!trusted) return;
  await runAtomCommand(appAtomRegistry, environmentCatalog.trustHostIdentity, {
    environmentId,
    pin,
  });
}

/** The fingerprints to compare when a device says a host's key changed. */
export async function showEncryptionKeys(
  keys: ReadonlyArray<{ readonly label: string; readonly fingerprint: string }>,
): Promise<void> {
  const pressed = await showAlert(
    m(msg("Encryption keys")),
    [
      ...keys.map(({ label, fingerprint }) => `${label}\n${fingerprint}`),
      m(msg("If a device says a key changed, compare the one it shows with these.")),
    ].join("\n\n"),
    [{ title: m(msg("Close")), style: "cancel" }, { title: m(msg("More info")) }],
  );
  if (pressed === 1) openUrl(END_TO_END_ENCRYPTION_DOCS_URL);
}

/**
 * Asks which switch gives way when guest links and Require encryption would both be on; null when
 * canceled. Android alerts hold three buttons, so the docs link is behind the Encryption keys row.
 */
export async function chooseGuestLinksEncryption(
  turningOn: GuestLinksEncryptionSwitch,
): Promise<"keep-both" | "turn-off-other" | null> {
  const pressed = await showAlert(
    m(msg("Guest links aren't end-to-end encrypted")),
    m(
      msg(
        "Guests open their link in a browser, which can't use end-to-end encryption. Their connection is encrypted like any website, and T3 Connect relays it as regular web traffic. Everything else from other networks stays end-to-end encrypted.",
      ),
    ),
    [
      { title: m(msg("Cancel")), style: "cancel" },
      {
        title:
          turningOn === "require-encryption"
            ? m(msg("Turn off guest links"))
            : m(msg("Turn off Require encryption")),
      },
      { title: m(msg("Keep both on")) },
    ],
  );
  return pressed === 1 ? "turn-off-other" : pressed === 2 ? "keep-both" : null;
}
