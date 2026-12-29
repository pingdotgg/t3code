import { useQuery } from "@tanstack/react-query";
import { type SubmitEvent, useState } from "react";

import { authClient, authProblem } from "../lib/auth";
import { signInProvidersQuery } from "../lib/queries";
import { forgetSsoProblem, ssoProblem, startSso } from "../lib/sso";
import { CenteredPage } from "./CenteredPage";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Field, Input } from "./ui/field";

export function SignIn() {
  // The password works without this answer, so there is nothing to report when it fails.
  const { data: sso } = useQuery(signInProvidersQuery);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState(ssoProblem);
  const attempt = async (run: () => Promise<string | undefined>) => {
    setPending(true);
    forgetSsoProblem();
    setProblem(undefined);
    setProblem(await run());
    setPending(false);
  };
  const signIn = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void attempt(() =>
      authProblem(
        authClient.signIn.email({
          email: String(fields.get("email")),
          password: String(fields.get("password")),
        }),
      ),
    );
  };
  const continueWith = (providerId: string) =>
    void attempt(() =>
      startSso(sso?.authOrigin ?? window.location.origin, providerId).then(
        () => undefined,
        () => "This browser cannot use single sign-on here. Open the dashboard over HTTPS.",
      ),
    );
  const providers = sso?.providers ?? [];
  return (
    <CenteredPage>
      <title>Sign in | CabriCode Admin</title>
      <div className="flex flex-col gap-2">
        <h1 className="text-xl leading-tight font-semibold">Sign in</h1>
        <p className="text-muted-foreground">
          Use your CabriCode account. You need to be a superadmin, or an owner or admin of an
          organization.
        </p>
      </div>
      {problem && (
        <Alert role="alert" tone="error">
          {problem}
        </Alert>
      )}
      {providers.length > 0 && (
        <>
          <div className="flex flex-col gap-2">
            {providers.map(({ providerId, displayName }) => (
              <Button
                key={providerId}
                className="w-full"
                disabled={pending}
                onClick={() => continueWith(providerId)}
              >
                <span className="truncate">Continue with {displayName}</span>
              </Button>
            ))}
          </div>
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span aria-hidden className="h-px flex-1 bg-border" />
            or sign in with password
            <span aria-hidden className="h-px flex-1 bg-border" />
          </div>
        </>
      )}
      <form onSubmit={signIn} className="flex flex-col gap-4">
        <Field label="Email">
          <Input name="email" type="email" autoComplete="username" required />
        </Field>
        <Field label="Password">
          <Input name="password" type="password" autoComplete="current-password" required />
        </Field>
        {providers.length > 0 && (
          <p className="text-xs text-muted-foreground">
            If your organization requires single sign-on, only superadmins can use a password here,
            to get back in when a provider is down.
          </p>
        )}
        <div>
          <Button type="submit" variant="primary" disabled={pending}>
            {pending ? "Signing in…" : "Sign in"}
          </Button>
        </div>
      </form>
    </CenteredPage>
  );
}
