import {
  CABRICODE_MFA_COMPLETE_PATH,
  CabriCodeMfaChallenge,
} from "@t3tools/contracts/cabricodeSignIn";
import { useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { type ComponentProps, type SubmitEvent, useState } from "react";

import { authClient, authProblem, recheckSession } from "../lib/auth";
import { text } from "../lib/formFields";
import { signInProvidersQuery } from "../lib/queries";
import { forgetSsoProblem, ssoProblem, startSso } from "../lib/sso";
import { CenteredPage } from "./CenteredPage";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Field, Input } from "./ui/field";

const isChallenge = Schema.is(CabriCodeMfaChallenge);

/** Sends one form at a time, and keeps what the server refused it with. */
function useAttempt(initialProblem?: string) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState(initialProblem);
  const attempt = async (run: () => Promise<string | undefined>) => {
    setPending(true);
    forgetSsoProblem();
    setProblem(undefined);
    setProblem(await run());
    setPending(false);
  };
  return { pending, problem, attempt };
}

function Problem({ children }: { readonly children: string | undefined }) {
  return (
    children && (
      <Alert role="alert" tone="error">
        {children}
      </Alert>
    )
  );
}

/** The password was right; the account also wants a code. */
export function TwoFactorStep({
  challengeToken,
  onCancel,
}: {
  readonly challengeToken: string;
  readonly onCancel: () => void;
}) {
  const [withBackupCode, setWithBackupCode] = useState(false);
  const { pending, problem, attempt } = useAttempt();
  const verify = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = text(new FormData(event.currentTarget), "code");
    void attempt(async () => {
      const refused = await authProblem(
        authClient.$fetch(`${window.location.origin}${CABRICODE_MFA_COMPLETE_PATH}`, {
          method: "POST",
          body: { challengeToken, code },
        }),
      );
      if (refused === undefined) recheckSession();
      return refused;
    });
  };
  const input: ComponentProps<typeof Input> = withBackupCode
    ? { placeholder: "XXXX-XXXX", maxLength: 16, autoComplete: "off", autoCapitalize: "characters" }
    : {
        inputMode: "numeric",
        placeholder: "123456",
        maxLength: 7,
        pattern: String.raw`\s*\d{3}\s?\d{3}\s*`,
        title: "The six digits that your app shows",
        autoComplete: "one-time-code",
      };
  return (
    <CenteredPage>
      <title>Two-factor verification | CabriCode Admin</title>
      <div className="flex flex-col gap-2">
        <h1 className="text-xl leading-tight font-semibold">Two-factor verification</h1>
        <p className="text-muted-foreground">
          {withBackupCode
            ? "Enter one of the backup codes you saved. Each works once."
            : "Enter the code that your authenticator app shows for CabriCode."}
        </p>
      </div>
      <Problem>{problem}</Problem>
      <form onSubmit={verify} className="flex flex-col gap-4">
        <Field label={withBackupCode ? "Backup code" : "Authentication code"}>
          <Input
            key={String(withBackupCode)}
            name="code"
            className="font-mono"
            required
            autoFocus
            spellCheck={false}
            {...input}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" disabled={pending}>
            {pending ? "Verifying…" : "Verify"}
          </Button>
          <Button variant="ghost" onClick={() => setWithBackupCode(!withBackupCode)}>
            {withBackupCode ? "Use the app instead" : "Use a backup code"}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Start over
          </Button>
        </div>
      </form>
    </CenteredPage>
  );
}

export function SignIn() {
  // The password works without this answer, so there is nothing to report when it fails.
  const { data: sso } = useQuery(signInProvidersQuery);
  const [challengeToken, setChallengeToken] = useState<string>();
  const { pending, problem, attempt } = useAttempt(ssoProblem());
  const signIn = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void attempt(() =>
      authProblem(
        authClient.signIn
          .email({
            email: String(fields.get("email")),
            password: String(fields.get("password")),
          })
          .then((answer) => {
            // Better Auth's types know of no such answer.
            const data: unknown = answer.data;
            if (isChallenge(data)) setChallengeToken(data.challengeToken);
            return answer;
          }),
      ),
    );
  };
  const continueWith = (provider: Parameters<typeof startSso>[1]) =>
    void attempt(() =>
      startSso(sso?.authOrigin ?? window.location.origin, provider).then(
        () => undefined,
        () => "This browser cannot use single sign-on here. Open the dashboard over HTTPS.",
      ),
    );
  if (challengeToken !== undefined) {
    return (
      <TwoFactorStep
        challengeToken={challengeToken}
        onCancel={() => setChallengeToken(undefined)}
      />
    );
  }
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
      <Problem>{problem}</Problem>
      {providers.length > 0 && (
        <>
          <div className="flex flex-col gap-2">
            {providers.map((provider) => (
              <Button
                key={provider.providerId}
                className="w-full"
                disabled={pending}
                onClick={() => continueWith(provider)}
              >
                <span className="truncate">Continue with {provider.displayName}</span>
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
