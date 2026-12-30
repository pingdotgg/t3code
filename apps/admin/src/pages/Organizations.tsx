import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeAdminMember, CabriCodeAdminOrg } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId, CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { ConfirmButton } from "../components/ConfirmButton";
import { CopyLink } from "../components/CopyLink";
import { FormDialog } from "../components/FormDialog";
import { TEXT_LINK } from "../components/links";
import { OrgSettingsPanel } from "../components/OrgSettingsPanel";
import { Page } from "../components/Page";
import { ErrorNotice, QueryState } from "../components/QueryState";
import { TeamsPanel } from "../components/TeamsPanel";
import { Timestamp } from "../components/Timestamp";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Field, Input, NameField } from "../components/ui/field";
import { Select } from "../components/ui/select";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { Tab, TabList } from "../components/ui/tabs";
import { toast } from "../components/ui/toast";
import { ORG_ROLES } from "../lib/access";
import { useAdmin, useOrgFilter } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { text } from "../lib/formFields";
import { inviteLink } from "../lib/inviteLink";
import { invitationsQuery, membersQuery, orgsQuery } from "../lib/queries";

const MEMBER_COLUMNS = ["Member", "Role", "Joined", ""];
const ORG_PAGES = [
  { to: "/environments", label: "Environments" },
  { to: "/policies", label: "Policies" },
  { to: "/analytics", label: "Analytics" },
  { to: "/audit-logs", label: "Audit logs" },
] as const;
const INVITATION_COLUMNS = ["Email", "Role", "Invited by", "Expires", ""];

function CreateOrganization() {
  const [, setOrgId] = useOrgFilter();
  return (
    <FormDialog
      label="Create organization"
      icon={<PlusIcon aria-hidden />}
      variant="primary"
      title="Create organization"
      description="You become its owner, and can invite others afterwards."
      onSubmit={(fields) =>
        callAdmin((client) =>
          client.organizations.create({ payload: { name: text(fields, "name") } }),
        )
      }
      successMessage="Organization created"
      onSaved={({ id }) => setOrgId(id)}
    >
      <NameField />
    </FormDialog>
  );
}

export const suspendOrg = (orgId: CabriCodeOrgId, fields: FormData) =>
  callAdmin((client) =>
    client.organizations.suspend({
      params: { orgId },
      payload: { reason: text(fields, "reason") || null },
    }),
  );

export const unsuspendOrg = (orgId: CabriCodeOrgId) =>
  callAdmin((client) => client.organizations.unsuspend({ params: { orgId } }));

/** Keyed, so that the dialog of one never turns into the other's as the page reloads. */
function SuspensionButton({ org }: { readonly org: CabriCodeAdminOrg }) {
  if (org.suspendedAt !== null) {
    return (
      <ConfirmButton
        key="unsuspend"
        label="Unsuspend"
        accessibleLabel={`Unsuspend ${org.name}`}
        title={`Unsuspend ${org.name}?`}
        description="Its members get their access back, and its machines can connect again."
        successMessage="Organization unsuspended"
        onConfirm={() => unsuspendOrg(org.id)}
      />
    );
  }
  return (
    <ConfirmButton
      key="suspend"
      label="Suspend"
      accessibleLabel={`Suspend ${org.name}`}
      variant="danger"
      title={`Suspend ${org.name}?`}
      description="Its tunnels close now, and the sessions of everyone who was granted access to its machines are revoked. Nobody can open its issues or shared threads until you unsuspend it. Nothing is deleted."
      successMessage="Organization suspended"
      onConfirm={(fields) => suspendOrg(org.id, fields)}
    >
      <Field label="Reason (optional)">
        <Input name="reason" maxLength={500} autoComplete="off" />
      </Field>
    </ConfirmButton>
  );
}

function MemberRow({
  orgId,
  member,
  canManageOwners,
  onRoleError,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly member: CabriCodeAdminMember;
  readonly canManageOwners: boolean;
  readonly onRoleError: (error: unknown) => void;
}) {
  const { userId } = useAdmin();
  const setRole = useMutation({
    mutationFn: (role: CabriCodeOrgRole) =>
      callAdmin((client) =>
        client.organizations.setMemberRole({
          params: { orgId, memberId: member.id },
          payload: { role },
        }),
      ),
    onMutate: () => onRoleError(null),
    onSuccess: () => toast.success("Role updated"),
    onError: onRoleError,
  });
  const locked = member.role === "owner" && !canManageOwners;
  return (
    <tr>
      <Cell>
        <div className="flex items-center gap-2">
          <span className="font-medium">{member.name}</span>
          {member.userId === userId && <Badge>You</Badge>}
          {member.banned && <Badge tone="danger">Banned</Badge>}
        </div>
        <div className="text-xs text-muted-foreground">{member.email}</div>
      </Cell>
      <Cell>
        <Select
          label={`Role of ${member.email}`}
          hideLabel
          className="w-28"
          options={
            canManageOwners || locked
              ? ORG_ROLES
              : ORG_ROLES.filter((option) => option.value !== "owner")
          }
          value={setRole.isPending ? setRole.variables : member.role}
          onChange={(role) => {
            if (role !== member.role) setRole.mutate(role);
          }}
          disabled={locked || setRole.isPending}
        />
      </Cell>
      <Cell>
        <Timestamp value={member.joinedAt} />
      </Cell>
      <Cell className="text-right">
        <ConfirmButton
          label="Remove"
          accessibleLabel={`Remove ${member.email}`}
          variant="danger"
          disabled={locked}
          title={`Remove ${member.email}?`}
          description="They leave its teams, and lose access to the organization's environments and issues. You can invite them again."
          successMessage="Member removed"
          onConfirm={() =>
            callAdmin((client) =>
              client.organizations.removeMember({ params: { orgId, memberId: member.id } }),
            )
          }
        />
      </Cell>
    </tr>
  );
}

/** An org's admin leaves its owners alone. The server refuses the rest, in its own words. */
function useCanManageOwners(orgId: CabriCodeOrgId) {
  const { userId, isSuperadmin } = useAdmin();
  const members = useQuery(membersQuery(orgId));
  return (
    isSuperadmin ||
    members.data?.some((member) => member.userId === userId && member.role === "owner") === true
  );
}

export function Members({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const members = useQuery(membersQuery(orgId));
  const canManageOwners = useCanManageOwners(orgId);
  const [roleError, setRoleError] = useState<unknown>(null);
  return (
    <div className="flex flex-col gap-3">
      {roleError !== null && <ErrorNotice error={roleError} />}
      <QueryState query={members}>
        {(rows) => (
          <Table label="Members" columns={MEMBER_COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={MEMBER_COLUMNS.length}>Nobody is in here yet.</EmptyRow>
            )}
            {rows.map((member) => (
              <MemberRow
                key={member.id}
                orgId={orgId}
                member={member}
                canManageOwners={canManageOwners}
                onRoleError={setRoleError}
              />
            ))}
          </Table>
        )}
      </QueryState>
      {!canManageOwners && (
        <p className="text-xs text-muted-foreground">
          Only an owner or a superadmin can change owners.
        </p>
      )}
    </div>
  );
}

function InviteForm({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const { isSuperadmin } = useAdmin();
  const canManageOwners = useCanManageOwners(orgId);
  const [role, setRole] = useState<CabriCodeOrgRole>("member");
  const invite = useMutation({
    mutationFn: (email: string) =>
      callAdmin((client) =>
        client.organizations.invite({ params: { orgId }, payload: { email, role } }),
      ),
    onSuccess: () => toast.success("Invitation created"),
  });
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs/5">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          invite.mutate(String(new FormData(form).get("email")).trim(), {
            onSuccess: () => form.reset(),
          });
        }}
      >
        <Field label="Email" className="min-w-52 flex-1">
          <Input name="email" type="email" required maxLength={320} autoComplete="off" />
        </Field>
        <Select
          label="Role"
          className="w-28"
          options={
            canManageOwners ? ORG_ROLES : ORG_ROLES.filter((option) => option.value !== "owner")
          }
          value={role}
          onChange={setRole}
        />
        <Button type="submit" variant="primary" disabled={invite.isPending}>
          Invite member
        </Button>
      </form>
      {!isSuperadmin && (
        <p className="text-xs text-muted-foreground">
          Unless sign-up is open to everyone, someone without a CabriCode account needs their
          invitation from a superadmin.
        </p>
      )}
      {invite.isError && <ErrorNotice error={invite.error} />}
      {invite.isSuccess && (
        <CopyLink
          key={invite.data.invitation.id}
          label={`Invitation link for ${invite.data.invitation.email}`}
          url={inviteLink(invite.data.invitePath)}
        />
      )}
    </div>
  );
}

function Invitations({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const invitations = useQuery(invitationsQuery(orgId));
  return (
    <div className="flex flex-col gap-3">
      <InviteForm orgId={orgId} />
      <QueryState query={invitations}>
        {(rows) => (
          <Table label="Pending invitations" columns={INVITATION_COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={INVITATION_COLUMNS.length}>
                No invitation is waiting for an answer.
              </EmptyRow>
            )}
            {rows.map((invitation) => (
              <tr key={invitation.id}>
                <Cell className="font-medium">{invitation.email}</Cell>
                <Cell>
                  <Badge>{invitation.role}</Badge>
                </Cell>
                <Cell className="text-muted-foreground">{invitation.inviterEmail}</Cell>
                <Cell>
                  <Timestamp value={invitation.expiresAt} />
                </Cell>
                <Cell className="text-right">
                  <ConfirmButton
                    label="Revoke"
                    accessibleLabel={`Revoke the invitation of ${invitation.email}`}
                    variant="danger"
                    title={`Revoke the invitation of ${invitation.email}?`}
                    description="Its link stops working. You can send a new one."
                    successMessage="Invitation revoked"
                    onConfirm={() =>
                      callAdmin((client) =>
                        client.organizations.cancelInvitation({
                          params: { orgId, invitationId: invitation.id },
                        }),
                      )
                    }
                  />
                </Cell>
              </tr>
            ))}
          </Table>
        )}
      </QueryState>
    </div>
  );
}

function OrganizationDetail({ org }: { readonly org: CabriCodeAdminOrg }) {
  const { isSuperadmin } = useAdmin();
  return (
    <section aria-label={org.name} className="flex min-w-0 flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold wrap-break-word">{org.name}</h2>
          <p className="text-xs text-muted-foreground">
            <span className="font-mono">{org.id}</span>, created <Timestamp value={org.createdAt} />
          </p>
        </div>
        {isSuperadmin && <SuspensionButton org={org} />}
      </div>
      <nav aria-label={`More about ${org.name}`} className="flex flex-wrap gap-x-4 gap-y-2">
        {ORG_PAGES.map(({ to, label }) => (
          <Link key={to} to={to} search={{ org: org.id }} className={TEXT_LINK}>
            {label}
          </Link>
        ))}
      </nav>
      {org.suspendedAt !== null && (
        <Alert role="note" tone="error">
          Suspended since <Timestamp value={org.suspendedAt} />.{" "}
          {org.suspendedReason ? `Reason: ${org.suspendedReason}` : "No reason was given."}
        </Alert>
      )}
      <Tabs.Root defaultValue="members">
        <TabList>
          <Tab value="members">Members</Tab>
          <Tab value="teams">Teams</Tab>
          <Tab value="invitations">Invitations</Tab>
          <Tab value="settings">Settings</Tab>
        </TabList>
        <Tabs.Panel value="members">
          <Members orgId={org.id} />
        </Tabs.Panel>
        <Tabs.Panel value="teams">
          <TeamsPanel org={org} />
        </Tabs.Panel>
        <Tabs.Panel value="invitations">
          <Invitations orgId={org.id} />
        </Tabs.Panel>
        <Tabs.Panel value="settings">
          <OrgSettingsPanel org={org} />
        </Tabs.Panel>
      </Tabs.Root>
    </section>
  );
}

export function OrganizationsPage() {
  const { isSuperadmin } = useAdmin();
  const [orgId] = useOrgFilter();
  const orgs = useQuery(orgsQuery);
  const selected = orgs.data?.find(({ id }) => id === orgId);
  return (
    <Page
      title="Organizations"
      description="Who belongs where, and with which role."
      actions={isSuperadmin && <CreateOrganization />}
    >
      <QueryState query={orgs}>
        {(rows) => (
          <div className="grid items-start gap-6 xl:grid-cols-[20rem_minmax(0,1fr)]">
            <ul
              aria-label="Organizations"
              className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs/5"
            >
              {rows.length === 0 && (
                <li className="px-3 py-8 text-center text-muted-foreground">
                  There is no organization yet.
                </li>
              )}
              {rows.map((org) => (
                <li key={org.id}>
                  <Link
                    to="/organizations"
                    search={{ org: org.id }}
                    className="flex flex-col gap-0.5 px-4 py-3 transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:bg-accent"
                  >
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium">{org.name}</span>
                        {org.suspendedAt !== null && <Badge tone="danger">Suspended</Badge>}
                      </span>
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {org.slug}
                      </span>
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {org.memberCount} {org.memberCount === 1 ? "member" : "members"},{" "}
                      {org.environmentCount}{" "}
                      {org.environmentCount === 1 ? "environment" : "environments"}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
            {selected ? (
              <OrganizationDetail key={selected.id} org={selected} />
            ) : (
              <p className="rounded-xl border border-dashed px-3 py-10 text-center text-muted-foreground">
                Pick an organization to manage its members, teams, invitations and settings.
              </p>
            )}
          </div>
        )}
      </QueryState>
    </Page>
  );
}
