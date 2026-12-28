import { Dialog } from "@base-ui/react/dialog";
import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeAdminMember, CabriCodeAdminOrg } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId, CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { ConfirmButton } from "../components/ConfirmButton";
import { CopyLink } from "../components/CopyLink";
import { Page } from "../components/Page";
import { ErrorNotice, QueryState } from "../components/QueryState";
import { Timestamp } from "../components/Timestamp";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Field, Input } from "../components/ui/field";
import { Select } from "../components/ui/select";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { ORG_ROLES } from "../lib/access";
import { useAdmin, useOrgFilter } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { inviteLink } from "../lib/inviteLink";
import { invitationsQuery, membersQuery, orgsQuery } from "../lib/queries";

const MEMBER_COLUMNS = ["Member", "Role", "Joined", ""];
const INVITATION_COLUMNS = ["Email", "Role", "Invited by", "Expires", ""];

function CreateOrganization() {
  const [open, setOpen] = useState(false);
  const [, setOrgId] = useOrgFilter();
  const create = useMutation({
    mutationFn: (name: string) =>
      callAdmin((client) => client.organizations.create({ payload: { name } })),
  });
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (next) create.reset();
        setOpen(next);
      }}
    >
      <Dialog.Trigger render={<Button variant="primary" />}>
        <PlusIcon aria-hidden />
        Create organization
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 z-40 w-[min(28rem,calc(100vw-2rem))] -translate-1/2 rounded-lg border border-border bg-panel p-5 text-foreground shadow-xl outline-none">
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              const name = String(new FormData(event.currentTarget).get("name")).trim();
              create.mutate(name, {
                onSuccess: ({ id }) => {
                  setOpen(false);
                  setOrgId(id);
                },
              });
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Dialog.Title className="text-base font-semibold">Create organization</Dialog.Title>
              <Dialog.Description className="text-muted-foreground">
                You become its owner, and can invite others afterwards.
              </Dialog.Description>
            </div>
            <Field label="Name">
              <Input name="name" required maxLength={100} pattern=".*\S.*" autoComplete="off" />
            </Field>
            {create.isError && <ErrorNotice error={create.error} />}
            <div className="flex justify-end gap-2">
              <Dialog.Close render={<Button />}>Cancel</Dialog.Close>
              <Button type="submit" variant="primary" disabled={create.isPending}>
                Create organization
              </Button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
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
          description="They lose access to the organization's environments and issues. You can invite them again."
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
  });
  return (
    <div className="flex flex-col gap-3 rounded-md border border-border bg-panel p-4">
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

const TAB_CLASS =
  "h-9 cursor-pointer border-b-2 border-transparent px-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-active:border-foreground data-active:font-medium data-active:text-foreground";

function OrganizationDetail({ org }: { readonly org: CabriCodeAdminOrg }) {
  return (
    <section aria-label={org.name} className="flex min-w-0 flex-col gap-3">
      <div>
        <h2 className="text-base font-semibold">{org.name}</h2>
        <p className="text-xs text-muted-foreground">
          <span className="font-mono">{org.id}</span>, created <Timestamp value={org.createdAt} />
        </p>
      </div>
      <Tabs.Root defaultValue="members">
        <Tabs.List className="mb-3 flex gap-5 border-b border-border">
          <Tabs.Tab value="members" className={TAB_CLASS}>
            Members
          </Tabs.Tab>
          <Tabs.Tab value="invitations" className={TAB_CLASS}>
            Invitations
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="members">
          <Members orgId={org.id} />
        </Tabs.Panel>
        <Tabs.Panel value="invitations">
          <Invitations orgId={org.id} />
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
              className="divide-y divide-border overflow-hidden rounded-md border border-border bg-panel"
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
                    className="flex flex-col gap-0.5 px-3 py-2.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:bg-accent"
                  >
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="truncate font-medium">{org.name}</span>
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
              <p className="rounded-md border border-dashed border-border px-3 py-8 text-center text-muted-foreground">
                Pick an organization to manage its members and invitations.
              </p>
            )}
          </div>
        )}
      </QueryState>
    </Page>
  );
}
