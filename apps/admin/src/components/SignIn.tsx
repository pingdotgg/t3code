import { type SubmitEvent, useState } from "react";

import { authClient, authProblem } from "../lib/auth";
import { Attribution, BrandMark } from "./Brand";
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
    <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-6 p-6">
      <title>Sign in | CabriCode Admin</title>
      <BrandMark />
      <form
        onSubmit={(event) => void signIn(event)}
        className="flex flex-col gap-4 rounded-lg border border-border bg-panel p-5"
      >
        <div>
          <h1 className="text-lg font-semibold">Sign in</h1>
          <p className="text-muted-foreground">
            Use your CabriCode account. You need to be a superadmin, or an owner or admin of an
            organization.
          </p>
        </div>
        <Field label="Email">
          <Input name="email" type="email" autoComplete="username" required />
        </Field>
        <Field label="Password">
          <Input name="password" type="password" autoComplete="current-password" required />
        </Field>
        {problem && (
          <p role="alert" className="text-danger">
            {problem}
          </p>
        )}
        <Button type="submit" variant="primary" disabled={pending}>
          {pending ? "Signing in…" : "Sign in"}
        </Button>
      </form>
      <Attribution />
    </main>
  );
}
