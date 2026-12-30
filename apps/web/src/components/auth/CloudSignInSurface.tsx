import { readMfaChallenge } from "@t3tools/client-runtime/state/cabricodeAccount";
import { CABRICODE_MFA_COMPLETE_PATH } from "@t3tools/contracts/cabricodeSignIn";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { cloudRelayUrl } from "../../cloud/cabricodeAccount";
import {
  CabriCodeAuthRequestError,
  loadCabriCodeAuthClient,
  useCabriCodeAuth,
} from "../../cloud/cabricodeAuth";
import { readBootstrapStatus } from "../../cloud/cabricodeCloudApi";
import {
  type DesktopSignInRequest,
  desktopSignInCallbackUrl,
  readDesktopSignInRequest,
  readSignInReturnHref,
  withoutProviderParams,
} from "../clerk/authRedirect";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { AuthError, AuthField, AuthForm, useAuthSubmit } from "./CloudAuthForm";
import { MfaCodeField } from "./MfaCodeField";
import {
  ProviderSignInButtons,
  providerReturnHref,
  signInWithProvider,
  useProviderRefusal,
} from "./ProviderSignIn";

interface SignInResult {
  readonly electron_authorization_code?: string;
  /** The Better Auth client is already following the answer's URL, back into an OAuth request. */
  readonly redirect?: boolean;
}

/** Answers with a challenge instead when the account also wants a code. */
async function signIn(
  path: "/sign-in/email" | typeof CABRICODE_MFA_COMPLETE_PATH,
  proof: Readonly<Record<string, string>>,
  desktop: DesktopSignInRequest | null,
): Promise<SignInResult> {
  const client = await loadCabriCodeAuthClient();
  const query = withoutProviderParams(new URL(window.location.href)).search.slice(1);
  const url = path === "/sign-in/email" ? path : `${cloudRelayUrl()}${path}`;
  const { data, error } = await client.$fetch<SignInResult>(url, {
    method: "POST",
    // `oauth_query` lets the cloud resume the OAuth request that sent the browser here.
    body: new URLSearchParams(query).has("sig") ? { ...proof, oauth_query: query } : proof,
    ...(desktop ? { query: desktop.query } : {}),
  });
  if (error) throw CabriCodeAuthRequestError.from(error);
  return data;
}

const isRequestError = Schema.is(CabriCodeAuthRequestError);

async function transferSession(desktop: DesktopSignInRequest): Promise<SignInResult> {
  const client = await loadCabriCodeAuthClient();
  const { data, error } = await client.$fetch<SignInResult>("/electron/transfer-user", {
    method: "POST",
    query: desktop.query,
    body: {},
  });
  if (error) throw CabriCodeAuthRequestError.from(error);
  return data;
}

export function CloudSignInSurface() {
  const gt = useGT();
  const { status, user, signOut } = useCabriCodeAuth();
  const [desktop] = useState(() => readDesktopSignInRequest(new URL(window.location.href)));
  const [providerReturn] = useState(providerReturnHref);
  const [returnHref] = useState(
    () => providerReturn ?? readSignInReturnHref(new URL(window.location.href)),
  );
  const refusal = useProviderRefusal();
  // An app that offers the provider itself names it, so its user does not have to pick it again.
  const [requestedProvider, setRequestedProvider] = useState(() =>
    new URLSearchParams(window.location.search).get("provider"),
  );
  const [appUrl, setAppUrl] = useState<string | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const submit = useAuthSubmit();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the cloud once whether it still needs its first account
  useEffect(() => {
    // Signing in still works when this read fails, so there is nothing to report.
    readBootstrapStatus().then(
      (bootstrap) => setSetupRequired(bootstrap.setupRequired),
      () => undefined,
    );
  }, []);

  const startsProvider =
    status === "ready" && user === null && refusal === null && requestedProvider !== null;
  const startRequestedProvider = useEffectEvent(() => {
    if (requestedProvider === null) return;
    // Coming back from the provider's page must not open it again.
    const page = new URL(window.location.href);
    page.searchParams.delete("provider");
    window.history.replaceState(window.history.state, "", page);
    void submit
      .run(() => signInWithProvider(requestedProvider, returnHref))
      .then(() => setRequestedProvider(null));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the provider the page's URL asks for once the cloud said nobody is signed in
  useEffect(() => {
    if (startsProvider) startRequestedProvider();
  }, [startsProvider]);

  const returnsFromProvider = user !== null && desktop === null && providerReturn !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaves for the page this tab was signing in for when the provider sends it back
  useEffect(() => {
    if (returnsFromProvider) window.location.replace(returnHref);
  }, [returnHref, returnsFromProvider]);

  const finish = ({ electron_authorization_code: code, redirect }: SignInResult) => {
    if (redirect) return;
    if (desktop && code) {
      const url = desktopSignInCallbackUrl(desktop, code);
      setAppUrl(url);
      window.location.assign(url);
      return;
    }
    window.location.assign(returnHref);
  };

  const enterPassword = async () => {
    const answer = await signIn("/sign-in/email", { email, password }, desktop);
    const challenge = readMfaChallenge(answer);
    if (challenge === null) return finish(answer);
    setCode("");
    setChallengeToken(challenge);
  };
  const enterCode = async (challenge: string) => {
    try {
      const proof = { challengeToken: challenge, code };
      finish(await signIn(CABRICODE_MFA_COMPLETE_PATH, proof, desktop));
    } catch (error) {
      setCode("");
      // Only a wrong code can be tried again. Everything else needs the password once more.
      if (!(isRequestError(error) && error.code === "INVALID_MFA_CODE")) setChallengeToken(null);
      throw error;
    }
  };

  if (appUrl !== null) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Signed in`}
          description={gt`Return to your app. You can close this page.`}
        />
        <div className="mt-6">
          <Button render={<a href={appUrl} />} variant="outline">
            <T>Open your app</T>
          </Button>
        </div>
      </StandalonePage>
    );
  }

  if (setupRequired) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Set up CabriCode`}
          description={gt`This server has no accounts yet. Create the first one to continue.`}
        />
        <div className="mt-6">
          <Button render={<a href="/setup" />}>
            <T>Start setup</T>
          </Button>
        </div>
      </StandalonePage>
    );
  }

  // A form shown while the saved session loads would vanish under someone already typing in it.
  if (status === "loading" || returnsFromProvider) {
    return (
      <StandalonePage>
        <StandalonePageHeader title={gt`Sign in`} description={gt`Checking your account…`} />
      </StandalonePage>
    );
  }

  // Never automatic: another page or app can open this one.
  if (user && !submit.pending) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={desktop ? gt`Sign in to your app` : gt`You're signed in`}
          description={
            <T>
              Signed in as <Var>{user.email}</Var>.
            </T>
          }
        />
        <div className="mt-6 space-y-4">
          <AuthError>{submit.error}</AuthError>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() =>
                void submit.run(async () => finish(desktop ? await transferSession(desktop) : {}))
              }
            >
              <T>Continue</T>
            </Button>
            <Button variant="outline" onClick={() => void submit.run(signOut)}>
              <T>Use another account</T>
            </Button>
          </div>
        </div>
      </StandalonePage>
    );
  }

  if (startsProvider) {
    return (
      <StandalonePage>
        <StandalonePageHeader title={gt`Sign in`} description={gt`Opening your provider…`} />
      </StandalonePage>
    );
  }

  if (challengeToken !== null) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Two-factor verification`}
          description={gt`Your account also asks for a code from your authenticator app.`}
        />
        <AuthForm
          submit={submit}
          submitLabel={submit.pending ? gt`Verifying…` : gt`Verify`}
          onSubmit={() => enterCode(challengeToken)}
          secondaryAction={
            <Button
              variant="outline"
              disabled={submit.pending}
              onClick={() => setChallengeToken(null)}
            >
              <T>Back</T>
            </Button>
          }
        >
          <MfaCodeField allowsBackupCode autoFocus value={code} onChange={setCode} />
        </AuthForm>
      </StandalonePage>
    );
  }

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={desktop ? gt`Sign in to your app` : gt`Sign in`}
        description={gt`Use your CabriCode account.`}
      />
      {refusal === null ? null : (
        <div className="mt-6">
          <AuthError>{refusal}</AuthError>
        </div>
      )}
      <AuthForm
        submit={submit}
        submitLabel={submit.pending ? gt`Signing in…` : gt`Sign in`}
        onSubmit={enterPassword}
      >
        <AuthField
          label={gt`Email`}
          type="email"
          autoComplete="username"
          autoFocus
          value={email}
          onChange={(event) => setEmail(event.currentTarget.value)}
        />
        <AuthField
          label={gt`Password`}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.currentTarget.value)}
        />
      </AuthForm>
      <ProviderSignInButtons submit={submit} returnHref={returnHref} />
    </StandalonePage>
  );
}
