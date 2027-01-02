import type { AuthConnectDeviceRequest } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** What every client asks before it trusts a host's changed key: one tap must not be enough. */
export const trustHostKeyPrompt = (
  input: { readonly environment: string; readonly fingerprint: string },
  resolve: M,
) => ({
  title: resolve(msg`${{ environment: input.environment }}'s encryption key changed`),
  message: resolve(
    msg`Trust the new key only if ${{ environment: input.environment }} shows ${{ fingerprint: input.fingerprint }} under Sharing & access.`,
  ),
  confirm: resolve(msg("Trust new identity")),
});

/** Shown beside an approval code that a swapped encryption key would not change, else null. */
export const unverifiedApprovalNote = (
  request: Pick<AuthConnectDeviceRequest, "hostKeyUnverified">,
  resolve: M,
): string | null =>
  request.hostKeyUnverified
    ? resolve(
        msg(
          "This code can't check the encryption key. Expect that only from a browser or an older T3 Code app.",
        ),
      )
    : null;
