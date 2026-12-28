import { INVITATION_HEADER } from "@t3tools/client-runtime/relay";
import type { CabriCodeInvitationPreview } from "@t3tools/contracts/cabricodeCloud";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";

import {
  CabriCodeAuthRequestError,
  loadCabriCodeAuthClient,
  useCabriCodeAuth,
} from "../../cloud/cabricodeAuth";
import { CabriCodeCloudError, readInvitation } from "../../cloud/cabricodeCloudApi";
import { changeOrganization } from "../../cloud/managedAuth";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import {
  AuthError,
  AuthField,
  AuthForm,
  NEW_PASSWORD_LIMITS,
  useAuthSubmit,
} from "./CloudAuthForm";
import { ProviderSignInButtons, useProviderRefusal } from "./ProviderSignIn";

const isCloudError = Schema.is(CabriCodeCloudError);

async function acceptInvitation(invitationId: string): Promise<void> {
  const client = await loadCabriCodeAuthClient();
  const { data, error } = await client.organization.acceptInvitation({ invitationId });
  if (error) throw CabriCodeAuthRequestError.from(error);
  await changeOrganization(async () => {
    const { organizationId } = data.invitation;
    const active = await client.organization.setActive({ organizationId });
    if (active.error) throw CabriCodeAuthRequestError.from(active.error);
  });
  window.location.assign("/");
}

async function signUp(
  invitation: CabriCodeInvitationPreview,
  account: { readonly name: string; readonly password: string },
): Promise<void> {
  const client = await loadCabriCodeAuthClient();
  const { error } = await client.signUp.email(
    { ...account, email: invitation.email },
    { headers: { [INVITATION_HEADER]: invitation.id } },
  );
  if (error) throw CabriCodeAuthRequestError.from(error);
}

type Preview =
  | { readonly status: "loading" }
  | { readonly status: "gone" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly invitation: CabriCodeInvitationPreview };

export function AcceptInvitationSurface() {
  const gt = useGT();
  const { status, user } = useCabriCodeAuth();
  const [id] = useState(() => new URLSearchParams(window.location.search).get("id"));
  const [preview, setPreview] = useState<Preview>({ status: id ? "loading" : "gone" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the invitation this page's URL names, once
  useEffect(() => {
    if (!id) return;
    readInvitation(id).then(
      (invitation) => setPreview({ status: "ready", invitation }),
      (error: unknown) =>
        setPreview({
          status: isCloudError(error) && error.status === 404 ? "gone" : "error",
        }),
    );
  }, [id]);

  if (preview.status === "gone") {
    return (
      <Notice
        title={gt`This invitation is no longer valid`}
        description={gt`It expired, was already used or was withdrawn. Ask for a new one.`}
      />
    );
  }
  if (preview.status === "error" || (preview.status === "ready" && status === "error")) {
    return (
      <Notice
        title={gt`Could not load the invitation`}
        description={gt`Could not reach the server. Check your connection, then try again.`}
      >
        <Button onClick={() => window.location.reload()}>
          <T>Try again</T>
        </Button>
      </Notice>
    );
  }
  if (preview.status === "loading" || status === "loading") {
    return <Notice title={gt`Loading the invitation`} description={gt`One moment.`} />;
  }
  return <Invitation invitation={preview.invitation} userEmail={user?.email ?? null} />;
}

function Invitation({
  invitation,
  userEmail,
}: {
  readonly invitation: CabriCodeInvitationPreview;
  readonly userEmail: string | null;
}) {
  const gt = useGT();
  const { openSignIn, signOut } = useCabriCodeAuth();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  // Signing up changes `userEmail` before the invitation is accepted; the form stays until then.
  const [signingUp, setSigningUp] = useState(false);
  const submit = useAuthSubmit();
  const refusal = useProviderRefusal();
  const title = gt`Join ${{ organization: invitation.organizationName }}`;

  if (userEmail === null || (signingUp && submit.pending)) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={title}
          description={
            <T>
              Create an account for <Var>{invitation.email}</Var> to accept the invitation.
            </T>
          }
        />
        {refusal === null ? null : (
          <div className="mt-6">
            <AuthError>{refusal}</AuthError>
          </div>
        )}
        <AuthForm
          submit={submit}
          submitLabel={submit.pending ? gt`Joining…` : gt`Create account and join`}
          onSubmit={async () => {
            setSigningUp(true);
            await signUp(invitation, { name, password });
            await acceptInvitation(invitation.id);
          }}
          secondaryAction={
            <Button variant="outline" onClick={() => void openSignIn()}>
              <T>I already have an account</T>
            </Button>
          }
        >
          {/* Read-only, so a password manager saves the right account. */}
          <AuthField
            label={gt`Email`}
            type="email"
            autoComplete="username"
            readOnly
            value={invitation.email}
          />
          <AuthField
            label={gt`Your name`}
            autoComplete="name"
            autoFocus
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <AuthField
            label={gt`Password (at least 8 characters)`}
            type="password"
            autoComplete="new-password"
            {...NEW_PASSWORD_LIMITS}
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
          />
        </AuthForm>
        <ProviderSignInButtons submit={submit} />
      </StandalonePage>
    );
  }

  const isInvitee = userEmail.toLowerCase() === invitation.email.toLowerCase();
  return (
    <Notice
      title={title}
      description={
        isInvitee ? (
          <T>
            Signed in as <Var>{userEmail}</Var>.
          </T>
        ) : (
          <T>
            This invitation is for <Var>{invitation.email}</Var>, but you are signed in as{" "}
            <Var>{userEmail}</Var>.
          </T>
        )
      }
    >
      <AuthError>{submit.error}</AuthError>
      {isInvitee ? (
        <Button
          disabled={submit.pending}
          onClick={() => void submit.run(() => acceptInvitation(invitation.id))}
        >
          <T>Accept invitation</T>
        </Button>
      ) : (
        <Button disabled={submit.pending} onClick={() => void submit.run(signOut)}>
          <T>Use another account</T>
        </Button>
      )}
    </Notice>
  );
}

function Notice({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: React.ReactNode;
  readonly children?: React.ReactNode;
}) {
  return (
    <StandalonePage>
      <StandalonePageHeader title={title} description={description} />
      {children ? <div className="mt-6 space-y-4">{children}</div> : null}
    </StandalonePage>
  );
}
