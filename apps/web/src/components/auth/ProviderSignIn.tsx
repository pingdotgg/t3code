import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cabricodeAccount, cloudRelayUrl } from "../../cloud/cabricodeAccount";
import { CabriCodeAuthRequestError, loadCabriCodeAuthClient } from "../../cloud/cabricodeAuth";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  readSignInReturnHref,
  samlSignInUrl,
  signInPageHref,
  withoutProviderParams,
} from "../clerk/authRedirect";
import { Button } from "../ui/button";
import type { useAuthSubmit } from "./CloudAuthForm";

const RETURN_STORAGE_KEY = "cabricode:provider-sign-in-return";

/** The page this tab was signing in for when it left for a provider, or null if it did not. */
export function providerReturnHref(): string | null {
  const stored = window.sessionStorage.getItem(RETURN_STORAGE_KEY);
  if (stored === null) return null;
  window.sessionStorage.removeItem(RETURN_STORAGE_KEY);
  return readSignInReturnHref(new URL(signInPageHref(stored), window.location.href));
}

const listProviders = () =>
  Effect.runPromise(AtomRegistry.getResult(appAtomRegistry, cabricodeAccount.ssoProvidersAtom));

/** Leaves for the provider, which sends the browser back to this page. */
export async function signInWithProvider(providerId: string, returnHref?: string): Promise<void> {
  const page = withoutProviderParams(new URL(window.location.href));
  // The apps that name a provider in this page's URL do not say how it is reached.
  const provider = (await listProviders()).find((listed) => listed.providerId === providerId);
  if (provider?.protocol === "saml") {
    if (returnHref !== undefined) window.sessionStorage.setItem(RETURN_STORAGE_KEY, returnHref);
    window.location.assign(samlSignInUrl(cloudRelayUrl(), providerId, page));
    return;
  }
  const client = await loadCabriCodeAuthClient();
  const { error } = await client.$fetch("/sign-in/social", {
    method: "POST",
    body: {
      provider: providerId,
      callbackURL: page.href,
      errorCallbackURL: page.href,
      ...(page.searchParams.has("sig") ? { oauth_query: page.search.slice(1) } : {}),
    },
  });
  if (error) throw CabriCodeAuthRequestError.from(error);
  // The client is already following the answer's URL.
  if (returnHref !== undefined) window.sessionStorage.setItem(RETURN_STORAGE_KEY, returnHref);
}

// The cloud's own codes are in `checkSsoUser` (apps/cloud/src/auth/sso.ts), the others are Better Auth's.
const REFUSALS: Readonly<Record<string, string>> = {
  account_not_linked: msg(
    "An account with this email address already exists and is not connected to that provider. Sign in with your password, or ask your administrator to connect it.",
  ),
  email_not_verified: msg(
    "The provider has not verified your email address. Verify it there, then try again.",
  ),
  email_not_found: msg(
    "The provider did not share your email address. Ask your administrator to allow it, then try again.",
  ),
  signup_disabled: msg(
    "You have no account on this server yet. Ask your administrator to invite you.",
  ),
  invitation_required: msg(
    "You have no account on this server yet. Ask your administrator to invite you.",
  ),
  account_disabled: msg("Your account on this server is disabled. Ask your administrator."),
  access_denied: msg("Sign-in was canceled at the provider."),
};

// Anyone can write this page's URL, so its description of the error is never shown.
export function refusalMessage(code: string, m: MessageResolver): string {
  return m(
    REFUSALS[code] ??
      msg(
        "The provider's sign-in was refused. Use an account whose email domain this server accepts, or ask your administrator.",
      ),
  );
}

/** Why the provider sent the browser back without a session. */
export function useProviderRefusal(): string | null {
  const m = useMessages();
  const [code] = useState(() => new URLSearchParams(window.location.search).get("error"));
  return code === null ? null : refusalMessage(code, m);
}

export function ProviderSignInButtons({
  submit,
  returnHref,
}: {
  readonly submit: ReturnType<typeof useAuthSubmit>;
  readonly returnHref?: string;
}) {
  const gt = useGT();
  // The password still works when this read fails, so there is nothing to report.
  const providers = AsyncResult.getOrElse(
    useAtomValue(cabricodeAccount.ssoProvidersAtom),
    () => [],
  );
  if (providers.length === 0) return null;
  return (
    <div className="mt-6 space-y-3 border-t pt-6">
      <p className="text-xs text-muted-foreground">
        <T>Or use your organization's account</T>
      </p>
      <div className="flex flex-wrap gap-2">
        {providers.map(({ providerId, displayName }) => (
          <Button
            key={providerId}
            variant="outline"
            disabled={submit.pending}
            onClick={() => void submit.run(() => signInWithProvider(providerId, returnHref))}
          >
            {gt`Continue with ${{ provider: displayName }}`}
          </Button>
        ))}
      </div>
    </div>
  );
}
