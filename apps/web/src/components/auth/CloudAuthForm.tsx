import { SIGN_IN_REFUSALS } from "@t3tools/client-runtime/state/cabricodeAccount";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import { msg, useMessages } from "gt-react";
import { type ComponentProps, type ReactNode, type SubmitEvent, useId, useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

/** Matches the limits Better Auth and the setup endpoint enforce. */
export const NEW_PASSWORD_LIMITS = { minLength: 8, maxLength: 128 } as const;

export function AuthField({
  label,
  ...input
}: { readonly label: string } & Omit<ComponentProps<typeof Input>, "id" | "nativeInput">) {
  const id = useId();
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={input.autoComplete} nativeInput required {...input} />
    </div>
  );
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  ...SIGN_IN_REFUSALS,
  INVALID_EMAIL_OR_PASSWORD: msg("That email and password don't match."),
  USER_ALREADY_EXISTS: msg("This email already has an account. Sign in instead."),
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: msg("This email already has an account. Sign in instead."),
  DEVICE_invalid_request: msg(
    "That code is wrong or was already used. Check the code in your terminal.",
  ),
  DEVICE_expired_token: msg("This code has expired. Run the command again to get a new one."),
  INVITATION_REQUIRED: msg("Creating an account needs an invitation for this email address."),
};

function submitErrorMessage(error: unknown, m: MessageResolver): string {
  // Better Auth and the plain cloud requests reject with their HTTP status. What is left is a
  // refusal of the typed cloud API or a network failure.
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return sharedThreadErrorMessage(error, m);
  }
  const known = "code" in error ? ERROR_MESSAGES[String(error.code)] : undefined;
  if (known !== undefined) return m(known);
  if (error.status === 429) return m(msg("Too many attempts. Wait a minute, then try again."));
  return error instanceof Error && error.message
    ? error.message
    : m(msg("Something went wrong. Try again."));
}

/** Runs one request at a time and keeps the message of the last one that failed. */
export function useAuthSubmit() {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(submitErrorMessage(cause, m));
    }
    setPending(false);
  };
  return { pending, error, run };
}

export function AuthError({ children }: { readonly children: string | null }) {
  return children === null ? null : (
    <Alert variant="error">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function AuthForm({
  submit: { pending, error, run },
  submitLabel,
  onSubmit,
  children,
  secondaryAction,
}: {
  readonly submit: ReturnType<typeof useAuthSubmit>;
  readonly submitLabel: string;
  readonly onSubmit: () => Promise<void>;
  readonly children: ReactNode;
  readonly secondaryAction?: ReactNode;
}) {
  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(onSubmit);
  };
  return (
    <form className="mt-6 space-y-4" onSubmit={handleSubmit}>
      <fieldset className="space-y-4" disabled={pending}>
        {children}
      </fieldset>
      <AuthError>{error}</AuthError>
      <div className="flex flex-wrap gap-2">
        <Button disabled={pending} type="submit">
          {submitLabel}
        </Button>
        {secondaryAction}
      </div>
    </form>
  );
}
