import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { CabriCodeMfaSetup } from "@t3tools/contracts/cabricodeSignIn";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import { cabricodeAccount, runAccountCommand } from "../../cloud/cabricodeAccount";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { AuthField, AuthForm, useAuthSubmit } from "../auth/CloudAuthForm";
import { MfaCodeField } from "../auth/MfaCodeField";
import { showAnchoredCopyErrorToast } from "../ui/anchoredCopyToast";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { QRCodeSvg } from "../ui/qr-code";
import { toastManager } from "../ui/toast";

/** The secret and the backup codes live here only: the cloud never shows them again. */
type Step =
  | { readonly name: "password" | "renew" | "disable" }
  | { readonly name: "scan"; readonly setup: CabriCodeMfaSetup }
  | { readonly name: "saved"; readonly backupCodes: ReadonlyArray<string> };

export function TwoFactorSection() {
  const gt = useGT();
  const result = useAtomValue(cabricodeAccount.mfaStatusAtom);
  const refresh = useAtomRefresh(cabricodeAccount.mfaStatusAtom);
  const status = Option.getOrNull(AsyncResult.value(result));
  const [step, setStep] = useState<Step | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const submit = useAuthSubmit();

  const goTo = (next: Step | null) => {
    setPassword("");
    setCode("");
    setStep(next);
  };
  const cancel = (
    <Button variant="outline" disabled={submit.pending} onClick={() => goTo(null)}>
      <T>Cancel</T>
    </Button>
  );
  const passwordField = (
    <AuthField
      label={gt`Current password`}
      type="password"
      autoComplete="current-password"
      autoFocus
      value={password}
      onChange={(event) => setPassword(event.currentTarget.value)}
    />
  );
  const orgs = status?.requiredByOrgs.join(", ") ?? "";

  return (
    <section className="border-t py-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-sm leading-4.5 font-medium">
              <T>Two-factor authentication</T>
            </h3>
            {status?.enabled ? (
              <Badge variant="success">
                <T context="two-factor authentication is on">On</T>
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
            {status?.enabled ? (
              <T>
                Signing in with your password also takes a code from your authenticator app. Unused
                backup codes: <Var>{status.remainingBackupCodes}</Var>.
              </T>
            ) : (
              <T>
                Ask for a code from an authenticator app whenever someone signs in with your
                password.
              </T>
            )}
          </p>
          {orgs === "" ? null : (
            <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
              {gt`Required for people who sign in with a password by: ${{ orgs }}.`}
            </p>
          )}
        </div>
        {status === null || step !== null ? null : status.enabled ? (
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => goTo({ name: "renew" })}>
              <T>New backup codes</T>
            </Button>
            <Button
              size="sm"
              variant="destructive-outline"
              onClick={() => goTo({ name: "disable" })}
            >
              <T>Turn off</T>
            </Button>
          </div>
        ) : (
          <Button size="sm" variant="outline" onClick={() => goTo({ name: "password" })}>
            <T>Set up</T>
          </Button>
        )}
      </div>

      {status === null && AsyncResult.isFailure(result) && !result.waiting ? (
        <div className="mt-2 flex items-center gap-2" role="alert">
          <p className="text-xs text-destructive">
            <T>Could not load your two-factor settings.</T>
          </p>
          <Button size="sm" variant="outline" onClick={refresh}>
            <T>Try again</T>
          </Button>
        </div>
      ) : null}

      {step?.name === "password" ? (
        <AuthForm
          key="password"
          submit={submit}
          submitLabel={gt`Continue`}
          onSubmit={async () =>
            goTo({
              name: "scan",
              setup: await runAccountCommand(cabricodeAccount.setupMfa, password),
            })
          }
          secondaryAction={cancel}
        >
          {passwordField}
        </AuthForm>
      ) : null}

      {step?.name === "scan" ? (
        <AuthForm
          key="scan"
          submit={submit}
          submitLabel={submit.pending ? gt`Verifying…` : gt`Verify and turn on`}
          onSubmit={async () => {
            const { backupCodes } = await runAccountCommand(cabricodeAccount.verifyMfa, code);
            goTo({ name: "saved", backupCodes });
          }}
          secondaryAction={cancel}
        >
          <SetupKey setup={step.setup} />
          <MfaCodeField value={code} onChange={setCode} />
        </AuthForm>
      ) : null}

      {step?.name === "renew" ? (
        <AuthForm
          key="renew"
          submit={submit}
          submitLabel={gt`Create new codes`}
          onSubmit={async () => {
            const { backupCodes } = await runAccountCommand(
              cabricodeAccount.regenerateBackupCodes,
              code,
            );
            goTo({ name: "saved", backupCodes });
          }}
          secondaryAction={cancel}
        >
          <p className="text-xs leading-4.5 text-muted-foreground">
            <T>The backup codes you have now stop working.</T>
          </p>
          <MfaCodeField autoFocus value={code} onChange={setCode} />
        </AuthForm>
      ) : null}

      {step?.name === "disable" ? (
        <AuthForm
          key="disable"
          submit={submit}
          submitLabel={gt`Turn off two-factor authentication`}
          onSubmit={async () => {
            await runAccountCommand(cabricodeAccount.disableMfa, {
              currentPassword: password,
              code,
            });
            goTo(null);
            toastManager.add({ type: "success", title: gt`Two-factor authentication is off` });
          }}
          secondaryAction={cancel}
        >
          {passwordField}
          <MfaCodeField allowsBackupCode value={code} onChange={setCode} />
        </AuthForm>
      ) : null}

      {step?.name === "saved" ? (
        <BackupCodes backupCodes={step.backupCodes} onDone={() => goTo(null)} />
      ) : null}
    </section>
  );
}

function SetupKey({ setup }: { readonly setup: CabriCodeMfaSetup }) {
  const gt = useGT();
  const spaced = setup.secret.replace(/(.{4})(?=.)/g, "$1 ");
  return (
    <div className="flex flex-col gap-4 sm:flex-row">
      <QRCodeSvg
        value={setup.otpauthUri}
        size={160}
        level="M"
        marginSize={2}
        title={gt`Setup code for your authenticator app`}
        className="shrink-0"
      />
      <div className="min-w-0 space-y-3">
        <p className="text-xs leading-4.5 text-muted-foreground">
          <T>
            Scan this with an authenticator app, or enter the setup key there by hand. Then type the
            six digits that the app shows.
          </T>
        </p>
        <p data-broadcast-private className="font-mono text-xs break-words select-all">
          {spaced}
        </p>
        <div className="flex flex-wrap gap-2">
          <CopyButton value={setup.secret} label={gt`Copy setup key`} />
          <CopyButton value={setup.otpauthUri} label={gt`Copy setup link`} />
        </div>
      </div>
    </div>
  );
}

function BackupCodes({
  backupCodes,
  onDone,
}: {
  readonly backupCodes: ReadonlyArray<string>;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  return (
    <div className="mt-6 space-y-4" role="status">
      <div>
        <h4 className="text-sm leading-4.5 font-medium">
          <T>Save your backup codes</T>
        </h4>
        <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
          <T>
            Each one signs you in once if you lose your authenticator app. They are not shown again,
            so keep them somewhere safe, such as a password manager.
          </T>
        </p>
      </div>
      <ul
        data-broadcast-private
        className="grid w-fit grid-cols-2 gap-x-8 gap-y-1 rounded-lg border bg-muted/32 px-4 py-3 font-mono text-sm"
      >
        {backupCodes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onDone}>
          <T>I saved them</T>
        </Button>
        <CopyButton size="default" value={backupCodes.join("\n")} label={gt`Copy codes`} />
      </div>
    </div>
  );
}

function CopyButton({
  value,
  label,
  size = "sm",
}: {
  readonly value: string;
  readonly label: string;
  readonly size?: "sm" | "default";
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) => showAnchoredCopyErrorToast(ref, error, m),
  });
  return (
    <Button ref={ref} size={size} variant="outline" onClick={() => copyToClipboard(value)}>
      {isCopied ? gt`Copied` : label}
    </Button>
  );
}
