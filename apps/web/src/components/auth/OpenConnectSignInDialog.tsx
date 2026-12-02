import type { OpenConnectOAuthProvider } from "@t3tools/contracts/openconnect";
import { T, Var, useGT } from "gt-react";
import { CheckIcon, CopyIcon, KeyRoundIcon, ShieldAlertIcon } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { useCloudAuth } from "../../cloud/openConnectAuth";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";

type DialogViewMode = "signin" | "signup" | "recovery" | "recovery-codes";

const PROVIDER_LABELS: Readonly<Record<OpenConnectOAuthProvider, string>> = {
  github: "GitHub",
  google: "Google",
  apple: "Apple",
  oidc: "OIDC",
};

export function OpenConnectSignInDialog() {
  const {
    signInOpen,
    signInInitialMode,
    setSignInOpen,
    discovery,
    capabilities,
    signInWithPasskey,
    signUpWithPasskey,
    signInWithRecoveryCode,
    startSocialSignIn,
  } = useCloudAuth();
  const gt = useGT();

  const [mode, setMode] = useState<DialogViewMode>(signInInitialMode);
  const [prevOpen, setPrevOpen] = useState(signInOpen);
  if (signInOpen !== prevOpen) {
    setPrevOpen(signInOpen);
    if (signInOpen) {
      setMode(signInInitialMode);
    }
  }

  const [usernameHint, setUsernameHint] = useState("");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [bootstrapToken, setBootstrapToken] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [issuedRecoveryCodes, setIssuedRecoveryCodes] = useState<ReadonlyArray<string>>([]);
  const [copiedRecoveryCodes, setCopiedRecoveryCodes] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const conditionalAbortRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts and aborts WebAuthn conditional mediation alongside the visible sign-in input
  useEffect(() => {
    if (
      !signInOpen ||
      mode !== "signin" ||
      !capabilities?.conditionalGet ||
      discovery?.passkeys_enabled === false
    ) {
      return;
    }
    const controller = new AbortController();
    conditionalAbortRef.current = controller;
    void signInWithPasskey({
      mediation: "conditional",
      signal: controller.signal,
    }).catch(() => undefined);
    return () => {
      controller.abort();
      if (conditionalAbortRef.current === controller) {
        conditionalAbortRef.current = null;
      }
    };
  }, [
    capabilities?.conditionalGet,
    discovery?.passkeys_enabled,
    mode,
    signInOpen,
    signInWithPasskey,
  ]);

  const abortConditionalGet = () => {
    conditionalAbortRef.current?.abort();
    conditionalAbortRef.current = null;
  };

  const resetFormState = (nextMode: DialogViewMode) => {
    abortConditionalGet();
    setMode(nextMode);
    setError(null);
  };

  const handleOpenChange = (open: boolean) => {
    if (!open && mode === "recovery-codes") {
      setIssuedRecoveryCodes([]);
      setCopiedRecoveryCodes(false);
    }
    if (!open) {
      abortConditionalGet();
      setError(null);
      setPending(false);
    }
    setSignInOpen(open);
  };

  const handlePasskeySignIn = async (event?: FormEvent) => {
    event?.preventDefault();
    if (pending) return;
    abortConditionalGet();
    setPending(true);
    setError(null);
    const result = await signInWithPasskey();
    setPending(false);
    if (!result.ok && !result.cancelled) {
      setError(result.message ?? gt("Passkey sign-in failed."));
    }
  };

  const handlePasskeySignUp = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await signUpWithPasskey({
      ...(email.trim() ? { email: email.trim() } : {}),
      ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
      ...(bootstrapToken.trim() ? { bootstrapToken: bootstrapToken.trim() } : {}),
      ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),
    });
    setPending(false);
    if (!result.ok) {
      if (!result.cancelled) {
        setError(result.message ?? gt("Could not create passkey account."));
      }
      return;
    }
    if (result.recoveryCodes && result.recoveryCodes.length > 0) {
      setIssuedRecoveryCodes(result.recoveryCodes);
      setMode("recovery-codes");
    } else {
      handleOpenChange(false);
    }
  };

  const handleRecoverySignIn = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await signInWithRecoveryCode({
      email,
      recoveryCode,
    });
    setPending(false);
    if (!result.ok) {
      setError(result.message ?? gt("Invalid recovery code."));
    }
  };

  const handleCopyRecoveryCodes = async () => {
    if (issuedRecoveryCodes.length === 0) return;
    await navigator.clipboard?.writeText(issuedRecoveryCodes.join("\n"));
    setCopiedRecoveryCodes(true);
  };

  const providers = discovery?.providers_enabled ?? [];
  const passkeysEnabled = discovery?.passkeys_enabled ?? true;
  const signupMode = discovery?.signup_mode ?? "owner_bootstrap_token";

  return (
    <Dialog open={signInOpen} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-md" showCloseButton={mode !== "recovery-codes"}>
        <DialogHeader>
          <DialogTitle>
            {mode === "signup" ? (
              <T>Create mncode OpenConnect account</T>
            ) : mode === "recovery" ? (
              <T>Use a recovery code</T>
            ) : mode === "recovery-codes" ? (
              <T>Save your recovery codes</T>
            ) : (
              <T>Sign in to mncode OpenConnect</T>
            )}
          </DialogTitle>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            {error ? (
              <div
                className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
                role="alert"
              >
                <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                <span>{error}</span>
              </div>
            ) : null}

            {mode === "signin" ? (
              <>
                {passkeysEnabled ? (
                  <form className="space-y-3" onSubmit={(e) => void handlePasskeySignIn(e)}>
                    <div className="space-y-1.5">
                      <Label htmlFor="openconnect-username-input">
                        <T>Email or passkey</T>
                      </Label>
                      <Input
                        id="openconnect-username-input"
                        autoComplete="username webauthn"
                        placeholder={gt("you@example.com")}
                        value={usernameHint}
                        onChange={(e) => setUsernameHint(e.target.value)}
                      />
                    </div>
                    <Button className="w-full" disabled={pending} type="submit">
                      {pending ? <Spinner size="sm" /> : <KeyRoundIcon className="size-4" />}
                      <T>Sign in with passkey</T>
                    </Button>
                  </form>
                ) : null}

                {providers.length > 0 ? (
                  <div className="space-y-2">
                    {passkeysEnabled ? (
                      <div className="relative flex items-center py-1">
                        <div className="grow border-t border-border" />
                        <span className="mx-3 text-xs text-muted-foreground">
                          <T>or</T>
                        </span>
                        <div className="grow border-t border-border" />
                      </div>
                    ) : null}
                    <div className="grid gap-2">
                      {providers.map((provider) => (
                        <Button
                          key={provider}
                          variant="outline"
                          className="w-full"
                          disabled={pending}
                          onClick={() => {
                            abortConditionalGet();
                            startSocialSignIn(provider);
                          }}
                          type="button"
                        >
                          <T>
                            Continue with <Var>{PROVIDER_LABELS[provider]}</Var>
                          </T>
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
                  {String(discovery?.signup_mode) !== "closed" ? (
                    <button
                      className="cursor-pointer underline-offset-4 hover:text-foreground hover:underline"
                      onClick={() => resetFormState("signup")}
                      type="button"
                    >
                      <T>Create account</T>
                    </button>
                  ) : null}
                  <button
                    className="cursor-pointer underline-offset-4 hover:text-foreground hover:underline"
                    onClick={() => resetFormState("recovery")}
                    type="button"
                  >
                    <T>Use recovery code</T>
                  </button>
                </div>
              </>
            ) : null}

            {mode === "signup" ? (
              <form className="space-y-3" onSubmit={(e) => void handlePasskeySignUp(e)}>
                <div className="space-y-1.5">
                  <Label htmlFor="openconnect-signup-name">
                    <T>Display name</T>
                  </Label>
                  <Input
                    id="openconnect-signup-name"
                    autoComplete="name"
                    placeholder={gt("Your name")}
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="openconnect-signup-email">
                    <T>Email</T>
                  </Label>
                  <Input
                    id="openconnect-signup-email"
                    autoComplete="email"
                    type="email"
                    placeholder={gt("you@example.com")}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                {signupMode === "owner_bootstrap_token" ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="openconnect-bootstrap-token">
                      <T>Bootstrap token</T>
                    </Label>
                    <Input
                      id="openconnect-bootstrap-token"
                      autoComplete="off"
                      font="mono"
                      required
                      type="password"
                      placeholder={gt("Owner bootstrap token")}
                      value={bootstrapToken}
                      onChange={(e) => setBootstrapToken(e.target.value)}
                    />
                  </div>
                ) : signupMode === "invite_only" ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="openconnect-invite-code">
                      <T>Invite code</T>
                    </Label>
                    <Input
                      id="openconnect-invite-code"
                      autoComplete="off"
                      font="mono"
                      required
                      placeholder={gt("Invite code")}
                      value={inviteCode}
                      onChange={(e) => setInviteCode(e.target.value)}
                    />
                  </div>
                ) : null}

                <Button className="w-full" disabled={pending} type="submit">
                  {pending ? <Spinner size="sm" /> : <KeyRoundIcon className="size-4" />}
                  <T>Create passkey</T>
                </Button>

                <div className="border-t pt-3 text-xs text-muted-foreground">
                  <button
                    className="cursor-pointer underline-offset-4 hover:text-foreground hover:underline"
                    onClick={() => resetFormState("signin")}
                    type="button"
                  >
                    <T>Already have an account? Sign in</T>
                  </button>
                </div>
              </form>
            ) : null}

            {mode === "recovery" ? (
              <form className="space-y-3" onSubmit={(e) => void handleRecoverySignIn(e)}>
                <div className="space-y-1.5">
                  <Label htmlFor="openconnect-recovery-email">
                    <T>Email</T>
                  </Label>
                  <Input
                    id="openconnect-recovery-email"
                    autoComplete="email"
                    required
                    type="email"
                    placeholder={gt("you@example.com")}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="openconnect-recovery-code">
                    <T>Recovery code</T>
                  </Label>
                  <Input
                    id="openconnect-recovery-code"
                    autoComplete="one-time-code"
                    font="mono"
                    required
                    placeholder={gt("XXXX-XXXX")}
                    value={recoveryCode}
                    onChange={(e) => setRecoveryCode(e.target.value)}
                  />
                </div>
                <Button className="w-full" disabled={pending} type="submit">
                  {pending ? <Spinner size="sm" /> : null}
                  <T>Verify recovery code</T>
                </Button>
                <div className="border-t pt-3 text-xs text-muted-foreground">
                  <button
                    className="cursor-pointer underline-offset-4 hover:text-foreground hover:underline"
                    onClick={() => resetFormState("signin")}
                    type="button"
                  >
                    <T>Back to passkey sign-in</T>
                  </button>
                </div>
              </form>
            ) : null}

            {mode === "recovery-codes" ? (
              <div className="space-y-4">
                <p className="text-xs leading-4.5 text-muted-foreground">
                  <T>
                    Store these one-time recovery codes in a safe place. Each code can sign you in
                    once if you lose access to your passkeys, and they will not be shown again.
                  </T>
                </p>
                <div className="grid grid-cols-2 gap-2 rounded-lg border bg-muted/32 p-3 font-mono text-xs tabular-nums">
                  {issuedRecoveryCodes.map((code) => (
                    <div key={code} className="rounded px-2 py-1 text-foreground">
                      {code}
                    </div>
                  ))}
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                  <Button
                    variant="outline"
                    onClick={() => void handleCopyRecoveryCodes()}
                    type="button"
                  >
                    {copiedRecoveryCodes ? (
                      <CheckIcon className="size-4 text-success-foreground" />
                    ) : (
                      <CopyIcon className="size-4" />
                    )}
                    {copiedRecoveryCodes ? <T>Copied</T> : <T>Copy codes</T>}
                  </Button>
                  <Button
                    onClick={() => {
                      setIssuedRecoveryCodes([]);
                      setCopiedRecoveryCodes(false);
                      setSignInOpen(false);
                    }}
                    type="button"
                  >
                    <T>Continue</T>
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
