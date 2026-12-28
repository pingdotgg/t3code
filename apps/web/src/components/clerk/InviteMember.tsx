import { useAtomValue } from "@effect/atom-react";
import type { CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CopyIcon } from "lucide-react";
import { type SubmitEvent, useState } from "react";

import { activeOrganization, cabricodeAccount } from "../../cloud/cabricodeAccount";
import { inviteMember } from "../../cloud/cabricodeCloudApi";
import { configuredHostedAppUrl } from "../../hostedPairing";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { AuthError, useAuthSubmit } from "../auth/CloudAuthForm";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

type InvitedRole = Exclude<CabriCodeOrgRole, "owner">;

const ROLES: ReadonlyArray<{ readonly value: InvitedRole; readonly label: string }> = [
  { value: "member", label: msg("Member") },
  { value: "admin", label: msg("Admin") },
  { value: "viewer", label: msg("Viewer") },
];

export function InviteMember() {
  const active = activeOrganization(useAtomValue(cabricodeAccount.activeOrgAtom));
  // The server decides for itself; this only hides a form it would refuse.
  if (active?.role !== "owner" && active?.role !== "admin") return null;
  // Keyed, so a link for one organization never shows under another.
  return <InviteMemberForm key={active.id} organizationId={active.id} />;
}

function InviteMemberForm({ organizationId }: { readonly organizationId: string }) {
  const gt = useGT();
  const m = useMessages();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InvitedRole>("member");
  const [invited, setInvited] = useState<{ readonly email: string; readonly url: string } | null>(
    null,
  );
  const submit = useAuthSubmit();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "invitation link",
      unavailableMessage: msg("Clipboard API is unavailable while copying the invitation link."),
      failureMessage: msg("Failed to copy the invitation link to the clipboard."),
    },
  });

  const invite = async () => {
    setInvited(null);
    const created = await inviteMember(organizationId, { email: email.trim(), role });
    const url = new URL(created.invitePath, configuredHostedAppUrl() ?? window.location.origin);
    setInvited({ email: created.invitation.email, url: url.href });
    setEmail("");
  };
  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit.run(invite);
  };

  return (
    <section className="space-y-3 border-t py-4">
      <div>
        <h3 className="text-sm leading-4.5 font-medium">
          <T>Invite member</T>
        </h3>
        <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
          <T>Creates a link for one person, valid for 7 days. Send it to them yourself.</T>
        </p>
      </div>
      <form onSubmit={handleSubmit}>
        <fieldset className="flex flex-wrap items-center gap-2" disabled={submit.pending}>
          <div className="min-w-48 flex-1">
            <Input
              nativeInput
              required
              type="email"
              autoComplete="off"
              aria-label={gt`Email address to invite`}
              placeholder={gt`Email`}
              value={email}
              onChange={(event) => setEmail(event.currentTarget.value)}
            />
          </div>
          <Select
            value={role}
            onValueChange={(value) => {
              if (value !== null) setRole(value);
            }}
          >
            <SelectTrigger className="w-28 shrink-0" aria-label={gt`Role`}>
              <SelectValue>
                {m(ROLES.find(({ value }) => value === role)?.label ?? role)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {ROLES.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {m(label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button type="submit" variant="outline">
            {submit.pending ? gt`Creating link…` : gt`Create invite link`}
          </Button>
        </fieldset>
      </form>
      <AuthError>{submit.error}</AuthError>
      {invited ? (
        <div className="space-y-1.5" role="status">
          <p className="text-xs leading-4.5 text-muted-foreground">
            <T>
              Only <Var>{invited.email}</Var> can use this link.
            </T>
          </p>
          <div className="flex items-center gap-2">
            <Input
              readOnly
              aria-label={gt`Invitation link`}
              value={invited.url}
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => copyToClipboard(invited.url, undefined)}
            >
              <CopyIcon />
              {isCopied ? gt`Copied` : gt`Copy`}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
