import { T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";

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
} from "../clerk/authRedirect";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { AuthError, AuthField, AuthForm, useAuthSubmit } from "./CloudAuthForm";

interface SignInResult {
  readonly electron_authorization_code?: string;
  /** The Better Auth client is already following the answer's URL, back into an OAuth request. */
  readonly redirect?: boolean;
}

async function signIn(
  credentials: { readonly email: string; readonly password: string },
  desktop: DesktopSignInRequest | null,
): Promise<SignInResult> {
  const client = await loadCabriCodeAuthClient();
  const query = window.location.search.slice(1);
  const { data, error } = await client.$fetch<SignInResult>("/sign-in/email", {
    method: "POST",
    // `oauth_query` lets the cloud resume the OAuth request that sent the browser here.
    body: new URLSearchParams(query).has("sig")
      ? { ...credentials, oauth_query: query }
      : credentials,
    ...(desktop ? { query: desktop.query } : {}),
  });
  if (error) throw CabriCodeAuthRequestError.from(error);
  return data;
}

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
  const [returnHref] = useState(() => readSignInReturnHref(new URL(window.location.href)));
  const [appUrl, setAppUrl] = useState<string | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const submit = useAuthSubmit();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the cloud once whether it still needs its first account
  useEffect(() => {
    // Signing in still works when this read fails, so there is nothing to report.
    readBootstrapStatus().then(
      (bootstrap) => setSetupRequired(bootstrap.setupRequired),
      () => undefined,
    );
  }, []);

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

  if (appUrl !== null) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Signed in`}
          description={gt`Return to the desktop app. You can close this page.`}
        />
        <div className="mt-6">
          <Button render={<a href={appUrl} />} variant="outline">
            <T>Open the desktop app</T>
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
  if (status === "loading") {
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
          title={desktop ? gt`Sign in to the desktop app` : gt`You're signed in`}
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

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={desktop ? gt`Sign in to the desktop app` : gt`Sign in`}
        description={gt`Use your CabriCode account.`}
      />
      <AuthForm
        submit={submit}
        submitLabel={submit.pending ? gt`Signing in…` : gt`Sign in`}
        onSubmit={async () => finish(await signIn({ email, password }, desktop))}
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
    </StandalonePage>
  );
}
