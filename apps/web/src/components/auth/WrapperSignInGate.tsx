import { T, useGT } from "gt-react";
import { LogInIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { APP_BASE_NAME } from "../../branding";
import { isElectron } from "../../env";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useWrapperAuth } from "./WrapperAuthContext";

/** Blocks app entry until signed in whenever WorkOS auth is configured. */
export function WrapperSignInGate({ children }: { readonly children: ReactNode }) {
  const { isConfigured, isLoaded, isSignedIn, error, signIn } = useWrapperAuth();
  const gt = useGT();
  const [signingIn, setSigningIn] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  if (!isConfigured || isSignedIn) {
    return children;
  }

  const handleSignIn = () => {
    if (signingIn) return;
    setSigningIn(true);
    setLocalError(null);
    void signIn().then(
      () => {
        setSigningIn(false);
      },
      (cause: unknown) => {
        setLocalError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : gt`Could not start sign-in. Try again.`,
        );
        setSigningIn(false);
      },
    );
  };

  const displayError = localError ?? error;

  return (
    <div className="flex h-dvh min-h-0 w-full flex-col bg-background text-foreground">
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <main className="flex flex-1 items-center justify-center px-6 py-12">
        <div className="flex w-full max-w-sm flex-col items-start gap-4">
          <div className="space-y-1">
            <h1 className="text-lg font-semibold tracking-tight">
              {gt`Sign in to ${{ app: APP_BASE_NAME }}`}
            </h1>
            <p className="text-sm text-muted-foreground">
              <T>Sign in with your account to connect your workspace and devices.</T>
            </p>
          </div>
          {!isLoaded ? (
            <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner aria-hidden="true" size="sm" tone="muted" />
              <T>Checking session…</T>
            </div>
          ) : (
            <div className="flex flex-col items-start gap-3">
              <Button disabled={signingIn} onClick={handleSignIn}>
                <LogInIcon className="size-4" />
                {signingIn ? <T>Opening browser…</T> : <T>Sign in</T>}
              </Button>
              {displayError ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {displayError}
                </p>
              ) : null}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
