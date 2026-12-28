import { type SubmitEvent, useState } from "react";

import { authClient, authProblem } from "../lib/auth";
import { CenteredPage } from "./CenteredPage";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Field, Input } from "./ui/field";

export function SignIn() {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const signIn = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true);
    setProblem(undefined);
    const problem = await authProblem(
      authClient.signIn.email({
        email: String(fields.get("email")),
        password: String(fields.get("password")),
      }),
    );
    setPending(false);
    setProblem(problem);
  };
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
      <form onSubmit={(event) => void signIn(event)} className="flex flex-col gap-4">
        <Field label="Email">
          <Input name="email" type="email" autoComplete="username" required />
        </Field>
        <Field label="Password">
          <Input name="password" type="password" autoComplete="current-password" required />
        </Field>
        {problem && (
          <Alert role="alert" tone="error">
            {problem}
          </Alert>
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
