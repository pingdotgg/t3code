import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { CabriCodeAccountSession } from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import { MonitorIcon } from "lucide-react";
import { useState } from "react";

import { cabricodeAccount, runAccountCommand } from "../../cloud/cabricodeAccount";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import {
  AuthError,
  AuthField,
  AuthForm,
  NEW_PASSWORD_LIMITS,
  useAuthSubmit,
} from "../auth/CloudAuthForm";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ProviderCredentialsSection } from "./ProviderCredentialsSection";
import { TwoFactorSection } from "./TwoFactorSection";
import {
  ClerkUserProfilePage,
  ClerkUserProfileRefreshButton,
  ClerkUserProfileRow,
} from "./ClerkUserProfilePage";

export function AccountSecurityPage() {
  const gt = useGT();
  const sessions = useAtomValue(cabricodeAccount.sessionsAtom);
  const refresh = useAtomRefresh(cabricodeAccount.sessionsAtom);
  const loaded = Option.getOrNull(AsyncResult.value(sessions));
  return (
    <ClerkUserProfilePage
      title={gt`Security`}
      description={gt`Your password, two-factor authentication, AI provider keys, and where you are signed in.`}
      action={<ClerkUserProfileRefreshButton isPending={sessions.waiting} onClick={refresh} />}
    >
      <ChangePassword />
      <TwoFactorSection />
      <ProviderCredentialsSection />
      <section className="border-t py-4">
        <h3 className="text-sm leading-4.5 font-medium">
          <T>Active sessions</T>
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          <T>
            Revoking a session signs it out of the web, mobile and CLI at once. API keys, and CLIs
            signed in with a device code, belong to your account. They work until you change your
            password or an administrator revokes them.
          </T>
        </p>
        {AsyncResult.isFailure(sessions) && !sessions.waiting ? (
          <p className="mt-2 text-xs text-destructive" role="alert">
            <T>Could not load your sessions. Check your connection, then refresh.</T>
          </p>
        ) : null}
        {loaded === null ? (
          sessions.waiting ? (
            <p className="mt-2 text-xs text-muted-foreground" role="status">
              <T>Loading…</T>
            </p>
          ) : null
        ) : (
          <ul>
            {loaded.map((session) => (
              <SessionRow key={session.id} session={session} />
            ))}
          </ul>
        )}
      </section>
    </ClerkUserProfilePage>
  );
}

function ChangePassword() {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const submit = useAuthSubmit();

  const close = () => {
    setOpen(false);
    setCurrentPassword("");
    setNewPassword("");
  };
  const change = async () => {
    await runAccountCommand(cabricodeAccount.changePassword, { currentPassword, newPassword });
    close();
    toastManager.add({
      type: "success",
      title: gt`Password changed`,
      description: gt`Your other sessions were signed out and your API keys were revoked.`,
    });
  };

  return (
    <section className="border-t py-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-sm leading-4.5 font-medium">
            <T>Password</T>
          </h3>
          <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
            <T>Changing it signs out your other sessions and revokes all your API keys.</T>
          </p>
        </div>
        {open ? null : (
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
            <T>Change password</T>
          </Button>
        )}
      </div>
      {open ? (
        <AuthForm
          submit={submit}
          submitLabel={submit.pending ? gt`Changing password…` : gt`Change password`}
          onSubmit={change}
          secondaryAction={
            <Button variant="outline" disabled={submit.pending} onClick={close}>
              <T>Cancel</T>
            </Button>
          }
        >
          <AuthField
            label={gt`Current password`}
            type="password"
            autoComplete="current-password"
            autoFocus
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.currentTarget.value)}
          />
          <AuthField
            label={gt`New password (at least 8 characters)`}
            type="password"
            autoComplete="new-password"
            {...NEW_PASSWORD_LIMITS}
            value={newPassword}
            onChange={(event) => setNewPassword(event.currentTarget.value)}
          />
        </AuthForm>
      ) : null}
    </section>
  );
}

function SessionRow({ session }: { readonly session: CabriCodeAccountSession }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const submit = useAuthSubmit();
  const device = session.userAgent || gt`Unknown device`;
  const facts = [
    session.ipAddress,
    gt`Last used ${{ date: formatDateTimeTimestamp(session.updatedAt, timestampFormat) }}`,
    gt`Signed in ${{ date: formatDateTimeTimestamp(session.createdAt, timestampFormat) }}`,
  ];
  return (
    <ClerkUserProfileRow icon={<MonitorIcon className="size-4" />}>
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h4 dir="auto" className="line-clamp-2 text-sm leading-4.5 font-medium break-words">
              {device}
            </h4>
            {session.current ? (
              <Badge variant="success">
                <T>This device</T>
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
            {facts.filter(Boolean).join(" · ")}
          </p>
        </div>
        {/* Signing out ends this one. */}
        {session.current ? null : (
          <Button
            size="sm"
            variant="destructive-outline"
            aria-label={gt`Revoke the session on ${{ device }}`}
            disabled={submit.pending}
            onClick={() =>
              void submit.run(async () => {
                await runAccountCommand(cabricodeAccount.revokeSession, session.id);
              })
            }
          >
            <T>Revoke</T>
          </Button>
        )}
      </div>
      <AuthError>{submit.error}</AuthError>
    </ClerkUserProfileRow>
  );
}
