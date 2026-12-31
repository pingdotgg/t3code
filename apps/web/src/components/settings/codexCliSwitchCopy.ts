import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export const CODEX_CLI_SWITCH = {
  title: msg("Switch to Codex CLI"),
  body: msg("Switch in a few clicks, use your same account."),
  action: msg({ context: "verb, changes how Codex signs in" })`Switch`,
  dismiss: msg("Dismiss Codex CLI notice"),
  updateServer: msg("Update base-layer on this environment to switch to the Codex CLI."),
} as const;

export const CHATGPT_SWITCH_BACK = {
  title: msg("ChatGPT connection"),
  reason: msg("Switch back if Codex CLI sign-in fails or uses the wrong account."),
  action: msg("Switch back"),
} as const;

const THREADS_STOP = msg(
  "Threads running now stop. Thread history is kept, and Codex continues each thread from a summary.",
);

/** What the confirmation asks: the question on its own line, then what happens. */
export const codexCliSwitchPrompt = (
  {
    name,
    environment,
    email,
  }: {
    readonly name: string;
    readonly environment: string;
    readonly email: string | undefined;
  },
  resolve: MessageResolver,
) =>
  [
    resolve(msg`Switch ${{ provider: name }} to the CLI?`),
    resolve(THREADS_STOP),
    resolve(
      email
        ? msg`Codex will use the Codex CLI sign-in on ${{ environment }}, which may not be ${{ email }} or may be an API key. Check the account after switching and sign in if needed.`
        : msg`Codex will use the Codex CLI sign-in on ${{ environment }}, which may be a different account or an API key. Check the account after switching and sign in if needed.`,
    ),
    resolve(msg("You can switch back from this page.")),
  ].join("\n\n");

export const chatGptSwitchBackPrompt = (name: string, resolve: MessageResolver) =>
  [
    resolve(msg`Switch ${{ provider: name }} back to the ChatGPT connection?`),
    resolve(THREADS_STOP),
  ].join("\n");
