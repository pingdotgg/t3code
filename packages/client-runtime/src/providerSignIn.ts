import type { ServerProvider } from "@t3tools/contracts/server";
import { type Msg, msg } from "gt-i18n";

/** What signing out reaches beyond T3 Code, for a login the provider shares with its own CLI. */
export const providerSignOutNote = (
  provider: Pick<ServerProvider, "driver">,
  environment: string,
): Msg | string | null =>
  provider.driver === "githubCopilot"
    ? msg`This also signs out Copilot in the terminal and every other GitHub Copilot provider that uses this login on ${{ environment }}.`
    : null;

/** Asks before a provider keeps a login unencrypted, on a computer without a keychain. */
export const plaintextStorageQuestion = (provider: string, environment: string): Msg | string =>
  msg`${{ provider }} found no system keychain on ${{ environment }}. It can save your sign-in in a file there without encryption. Anyone who can read your files could use it.`;
