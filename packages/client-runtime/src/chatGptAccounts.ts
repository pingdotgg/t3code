import type { ProviderAuthMethod, ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { type Msg, msg } from "gt-i18n";

export const CHATGPT_METHOD = "chatgpt";
export const OTHER_CHATGPT_ACCOUNT_METHOD = "chatgpt-change-account";

/** The ChatGPT accounts an environment has signed in with before, the current one first. */
export const savedChatGptAccounts = (
  methods: ReadonlyArray<ProviderAuthMethod> | undefined,
): ReadonlyArray<ProviderAuthMethod> =>
  (methods ?? []).filter(({ id }) => id.startsWith("chatgpt-profile:"));

export const isChatGptMethod = ({ id }: Pick<ProviderAuthMethod, "id">): boolean =>
  id === CHATGPT_METHOD || id === OTHER_CHATGPT_ACCOUNT_METHOD || id.startsWith("chatgpt-profile:");

/**
 * The ways to sign in worth choosing between. With saved ChatGPT accounts that is one of them or a
 * different one; without, there is only ChatGPT.
 */
export function signInChoices(
  methods: ReadonlyArray<ProviderAuthMethod>,
): ReadonlyArray<ProviderAuthMethod> {
  if (!methods.some(({ id }) => id === CHATGPT_METHOD)) return methods;
  const saved = savedChatGptAccounts(methods);
  return methods.filter(
    ({ id }) =>
      !isChatGptMethod({ id }) ||
      (saved.length === 0
        ? id === CHATGPT_METHOD
        : id === OTHER_CHATGPT_ACCOUNT_METHOD || saved.some((account) => account.id === id)),
  );
}

/** Whose sign-in OpenAI's page expects, when the chosen account is known. */
export function chatGptSignInHint(
  auth: {
    readonly phase: ProviderAuthState["phase"];
    readonly methods?:
      | ReadonlyArray<{ readonly id: string; readonly accountEmail?: string | null | undefined }>
      | undefined;
  } | null,
  methodId: string | null,
): string | Msg | null {
  const email = auth?.methods?.find(({ id }) => id === methodId)?.accountEmail;
  return auth?.phase === "waiting" &&
    methodId !== null &&
    isChatGptMethod({ id: methodId }) &&
    email
    ? msg`Continue as ${{ email }} on OpenAI.`
    : null;
}

/** The same, in one line. */
export const CHATGPT_SIGN_OUT_HINT = msg("Disconnect T3 Code in ChatGPT's settings too.");

/** Said after a sign-out that OpenAI did not confirm. */
export const chatGptSignOutWarning = (
  auth: Pick<ProviderAuthState, "phase" | "message"> | null,
): string | null =>
  auth?.phase === "idle" && auth.message?.startsWith("Signed out locally.") ? auth.message : null;

export const CHATGPT_ACCOUNT_HINT = msg("On OpenAI, sign in with the account you choose here.");
