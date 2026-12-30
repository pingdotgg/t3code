import type { CabriCodeAdminUser } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { ConfirmButton } from "../components/ConfirmButton";
import { FormDialog } from "../components/FormDialog";
import { LoadMore } from "../components/LoadMore";
import { Page } from "../components/Page";
import { ErrorNotice, QueryState } from "../components/QueryState";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox, Field, Input, NameField } from "../components/ui/field";
import { Select } from "../components/ui/select";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { ORG_ROLES } from "../lib/access";
import { useAdmin } from "../lib/admin";
import { callAdmin, callSignInAdmin } from "../lib/adminApi";
import { rawText, text } from "../lib/formFields";
import { orgsQuery, usersQuery } from "../lib/queries";

const COLUMNS = ["User", "Instance role", "Status", "Active sessions", "Organizations", ""];
const route = getRouteApi("/users");
const OPEN_CONNECTIONS =
  "Connections open to any environment end immediately, or when that machine is next online. Turns and processes already running there are not stopped.";

const NEW_USER_ROLES = ORG_ROLES.filter(({ value }) => value !== "viewer");
const isNewUserRole = Schema.is(Schema.Literals(["owner", "admin", "member"]));

export const createUser = (fields: FormData) => {
  const orgId = text(fields, "orgId");
  const role = text(fields, "role");
  return callAdmin((client) =>
    client.users.create({
      payload: {
        email: text(fields, "email"),
        name: text(fields, "name"),
        password: Redacted.make(rawText(fields, "password")),
        ...(orgId !== "" && {
          orgId: CabriCodeOrgId.make(orgId),
          role: isNewUserRole(role) ? role : "member",
          createPersonalOrg: fields.get("createPersonalOrg") !== null,
        }),
      },
    }),
  );
};

export const resetPassword = (userId: string, fields: FormData) =>
  callAdmin((client) =>
    client.users.resetPassword({
      params: { userId },
      payload: { password: Redacted.make(rawText(fields, "password")) },
    }),
  );

export const resetMfa = (userId: string) =>
  callSignInAdmin((client) => client.mfaAdmin.reset({ params: { userId } }));

export const deleteUser = (userId: string) =>
  callAdmin((client) => client.users.delete({ params: { userId } }));

/** Shown as typed: whoever sets it has to pass it on. */
function PasswordField({ label }: { readonly label: string }) {
  return (
    <Field label={label}>
      <Input
        name="password"
        className="font-mono"
        required
        minLength={8}
        maxLength={128}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
      />
    </Field>
  );
}

/** Mounts with the dialog, so that each opening starts without an organization. */
function OrganizationFields() {
  const orgs = useQuery(orgsQuery);
  const [orgId, setOrgId] = useState<string | null>(null);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <Select
          label="Organization (optional)"
          name="orgId"
          value={orgId}
          onChange={setOrgId}
          options={[
            { value: null, label: "None" },
            ...(orgs.data ?? []).map(({ id, name }) => ({ value: id, label: name })),
          ]}
        />
        <Select label="Role in it" name="role" defaultValue="member" options={NEW_USER_ROLES} />
      </div>
      {orgId === null ? (
        <p className="text-xs text-muted-foreground">
          They get a personal workspace organization of their own.
        </p>
      ) : (
        <Checkbox name="createPersonalOrg" label="Also create a personal workspace organization" />
      )}
      {orgs.isError && <ErrorNotice error={orgs.error} />}
    </>
  );
}

function CreateUser() {
  return (
    <FormDialog
      label="Create user"
      icon={<PlusIcon aria-hidden />}
      variant="primary"
      title="Create user"
      description="No email is sent. Give them the address of the app and this password yourself, and ask them to change it."
      successMessage="User created"
      onSubmit={createUser}
    >
      <Field label="Email">
        <Input name="email" type="email" required maxLength={320} autoComplete="off" />
      </Field>
      <NameField />
      <PasswordField label="Temporary password (at least 8 characters)" />
      <OrganizationFields />
    </FormDialog>
  );
}

function Actions({ user }: { readonly user: CabriCodeAdminUser }) {
  const isSelf = user.id === useAdmin().userId;
  const isSuperadmin = user.instanceRole === "superadmin";
  const params = { userId: user.id };
  return (
    <>
      <div className="flex justify-end gap-2">
        <ConfirmButton
          label={isSuperadmin ? "Remove superadmin" : "Make superadmin"}
          accessibleLabel={`${isSuperadmin ? "Remove superadmin from" : "Make superadmin of"} ${user.email}`}
          disabled={isSelf}
          title={isSuperadmin ? `Demote ${user.email}?` : `Make ${user.email} a superadmin?`}
          description={
            isSuperadmin
              ? "They keep their account and their roles in organizations."
              : "They can manage every organization, environment and account on this instance, yours included."
          }
          successMessage={isSuperadmin ? "Superadmin role removed" : "Superadmin role given"}
          onConfirm={() =>
            callAdmin((client) =>
              client.users.setRole({
                params,
                payload: { role: isSuperadmin ? "user" : "superadmin" },
              }),
            )
          }
        />
        <ConfirmButton
          label="Revoke sessions"
          accessibleLabel={`Revoke sessions of ${user.email}`}
          title={`Revoke every session of ${user.email}?`}
          description={
            isSelf
              ? `You are signed out everywhere, this dashboard included. Your command line sign-ins end and your API keys are deleted. ${OPEN_CONNECTIONS}`
              : `They are signed out everywhere and can sign in again. Their command line sign-ins end and their API keys are deleted. ${OPEN_CONNECTIONS}`
          }
          successMessage="Sessions revoked"
          onConfirm={() => callAdmin((client) => client.users.revokeSessions({ params }))}
        />
        {user.banned ? (
          <ConfirmButton
            label="Unban"
            accessibleLabel={`Unban ${user.email}`}
            title={`Unban ${user.email}?`}
            description="They can sign in again."
            successMessage="User unbanned"
            onConfirm={() => callAdmin((client) => client.users.unban({ params }))}
          />
        ) : (
          <ConfirmButton
            label="Ban"
            accessibleLabel={`Ban ${user.email}`}
            variant="danger"
            disabled={isSelf}
            title={`Ban ${user.email}?`}
            description={`They are signed out everywhere, cannot sign in, and their machines stop being reachable. Their API keys are deleted and the invitations they sent are canceled. ${OPEN_CONNECTIONS}`}
            successMessage="User banned"
            onConfirm={(fields) => {
              const reason = String(fields.get("reason")).trim();
              return callAdmin((client) =>
                client.users.ban({ params, payload: reason === "" ? {} : { reason } }),
              );
            }}
          >
            <Field label="Reason (optional)">
              <Input name="reason" maxLength={500} autoComplete="off" />
            </Field>
          </ConfirmButton>
        )}
        {!isSelf && (
          <>
            <ConfirmButton
              label="Reset password"
              accessibleLabel={`Reset the password of ${user.email}`}
              title={`Reset the password of ${user.email}?`}
              description={`Every session, command line sign-in and API key of theirs is revoked immediately. No email is sent, so give them the new password yourself. ${OPEN_CONNECTIONS}`}
              successMessage="Password reset"
              onConfirm={(fields) => resetPassword(user.id, fields)}
            >
              <PasswordField label="New password (at least 8 characters)" />
            </ConfirmButton>
            {user.mfaEnabled && (
              <ConfirmButton
                label="Reset 2FA"
                accessibleLabel={`Reset 2FA of ${user.email}`}
                title={`Reset two-factor authentication of ${user.email}?`}
                description={`For someone who lost their authenticator app and their backup codes. Make sure it is really them who asks: afterwards their password alone signs them in, until they set it up again. Every session, command line sign-in and API key of theirs is revoked immediately. ${OPEN_CONNECTIONS}`}
                successMessage="Two-factor authentication reset"
                onConfirm={() => resetMfa(user.id)}
              />
            )}
            <ConfirmButton
              label="Delete"
              accessibleLabel={`Delete ${user.email}`}
              variant="danger"
              title={`Delete ${user.email}?`}
              description={`Their account is gone for good, and their machines are unlinked and lose their tunnels. This cannot be undone; ban them instead to keep the account. It is refused while they are the last owner of an organization with other members. An organization they are alone in is suspended. ${OPEN_CONNECTIONS}`}
              successMessage="User deleted"
              onConfirm={() => deleteUser(user.id)}
            />
          </>
        )}
      </div>
      {isSelf && (
        <p className="pt-1 text-right text-xs text-muted-foreground">
          You cannot ban, demote or delete yourself.
        </p>
      )}
    </>
  );
}

function UsersTable({ users }: { readonly users: ReadonlyArray<CabriCodeAdminUser> }) {
  const { userId } = useAdmin();
  return (
    <Table label="Users" columns={COLUMNS}>
      {users.length === 0 && <EmptyRow columns={COLUMNS.length}>No user matches.</EmptyRow>}
      {users.map((user) => (
        <tr key={user.id}>
          <Cell>
            <div className="flex items-center gap-2">
              <span className="font-medium">{user.email}</span>
              {user.id === userId && <Badge>You</Badge>}
              {user.mfaEnabled && <Badge tone="success">2FA</Badge>}
            </div>
            <div className="text-xs text-muted-foreground">{user.name}</div>
          </Cell>
          <Cell>
            <Badge tone={user.instanceRole === "superadmin" ? "warning" : "neutral"}>
              {user.instanceRole}
            </Badge>
          </Cell>
          <Cell>
            {user.banned ? (
              <>
                <Badge tone="danger">Banned</Badge>
                {user.banReason && (
                  <div className="max-w-48 pt-1 text-xs wrap-break-word text-muted-foreground">
                    {user.banReason}
                  </div>
                )}
              </>
            ) : (
              <Badge tone="success">Active</Badge>
            )}
          </Cell>
          <Cell className="tabular-nums">{user.activeSessionCount}</Cell>
          <Cell className="tabular-nums">{user.orgCount}</Cell>
          <Cell>
            <Actions user={user} />
          </Cell>
        </tr>
      ))}
    </Table>
  );
}

function UserList() {
  const { query: search } = route.useSearch();
  const navigate = route.useNavigate();
  const users = useInfiniteQuery(usersQuery(search));
  return (
    <Page
      title="Users"
      description="Every account on this instance, whatever organization is picked."
      actions={<CreateUser />}
    >
      <form
        role="search"
        key={search}
        className="flex max-w-md items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const query = String(new FormData(event.currentTarget).get("query")).trim();
          void navigate({ search: { query: query || undefined } });
        }}
      >
        <Field label="Name or email" className="flex-1">
          <Input name="query" type="search" defaultValue={search} maxLength={320} />
        </Field>
        <Button type="submit">Search</Button>
      </form>
      <QueryState query={users}>
        {({ pages }) => <UsersTable users={pages.flatMap((page) => page.items)} />}
      </QueryState>
      <LoadMore query={users} />
    </Page>
  );
}

export function UsersPage() {
  if (useAdmin().isSuperadmin) return <UserList />;
  return (
    <Page title="Users" description="Only a superadmin can manage accounts.">
      <p className="text-muted-foreground">
        To manage the people in your organization, open Organizations.
      </p>
    </Page>
  );
}
