import type { CabriCodeAdminUser } from "@t3tools/contracts/cabricodeAdmin";
import { useInfiniteQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { ConfirmButton } from "../components/ConfirmButton";
import { LoadMore } from "../components/LoadMore";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Field, Input } from "../components/ui/field";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { useAdmin } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { usersQuery } from "../lib/queries";

const COLUMNS = ["User", "Instance role", "Status", "Active sessions", "Organizations", ""];
const route = getRouteApi("/users");
/** The machine issued those sessions itself, and the cloud cannot take them back. */
const OPEN_CONNECTIONS =
  "Connections already open to someone else's environment can stay active for up to 1 hour, unless you force unlink it.";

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
          onConfirm={() => callAdmin((client) => client.users.revokeSessions({ params }))}
        />
        {user.banned ? (
          <ConfirmButton
            label="Unban"
            accessibleLabel={`Unban ${user.email}`}
            title={`Unban ${user.email}?`}
            description="They can sign in again."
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
      </div>
      {isSelf && (
        <p className="pt-1 text-right text-xs text-muted-foreground">
          You cannot ban or demote yourself.
        </p>
      )}
    </>
  );
}

export function UsersTable({ users }: { readonly users: ReadonlyArray<CabriCodeAdminUser> }) {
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
