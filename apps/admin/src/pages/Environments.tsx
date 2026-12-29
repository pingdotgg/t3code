import { Dialog } from "@base-ui/react/dialog";
import type { CabriCodeAdminEnvironment } from "@t3tools/contracts/cabricodeAdmin";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { XIcon } from "lucide-react";

import { ConfirmButton } from "../components/ConfirmButton";
import { GrantsPanel } from "../components/GrantsPanel";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { Timestamp } from "../components/Timestamp";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { DIALOG_BACKDROP, DIALOG_DESCRIPTION, DIALOG_TITLE } from "../components/ui/dialog-styles";
import { Checkbox } from "../components/ui/field";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { useOrgFilter } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { environmentsQuery } from "../lib/queries";

const COLUMNS = [
  "Environment",
  "Status",
  "Hostname",
  "Owner",
  "Provider",
  "Grants",
  "Last connected",
  "",
];
const route = getRouteApi("/environments");

function Status({ environment }: { readonly environment: CabriCodeAdminEnvironment }) {
  if (environment.revokedAt !== null) return <Badge tone="danger">Revoked</Badge>;
  return environment.online ? (
    <Badge tone="success" dot>
      Online
    </Badge>
  ) : (
    <Badge dot>Offline</Badge>
  );
}

function GrantsDrawer({ environment }: { readonly environment: CabriCodeAdminEnvironment }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger
        className="cursor-pointer rounded-sm text-left font-medium underline decoration-input underline-offset-4 outline-none hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Access grants of ${environment.label}`}
      >
        {environment.label}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className={DIALOG_BACKDROP} />
        <Dialog.Popup className="fixed inset-y-0 right-0 z-50 flex w-[min(52rem,100vw)] flex-col gap-4 overflow-y-auto border-l bg-popover p-6 text-foreground shadow-lg/5 transition-[opacity,translate] duration-200 ease-in-out outline-none data-ending-style:translate-x-8 data-ending-style:opacity-0 data-starting-style:translate-x-8 data-starting-style:opacity-0">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <Dialog.Title className={DIALOG_TITLE}>{environment.label}</Dialog.Title>
              <Dialog.Description className={DIALOG_DESCRIPTION}>
                Access grants in {environment.orgName}
              </Dialog.Description>
            </div>
            <Dialog.Close render={<Button variant="ghost" size="icon" aria-label="Close" />}>
              <XIcon aria-hidden />
            </Dialog.Close>
          </div>
          <GrantsPanel environment={environment} />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Row({ environment }: { readonly environment: CabriCodeAdminEnvironment }) {
  const active = environment.revokedAt === null;
  return (
    <tr>
      <Cell className="min-w-40">
        {active ? (
          <GrantsDrawer environment={environment} />
        ) : (
          <span className="font-medium text-muted-foreground">{environment.label}</span>
        )}
        <div className="text-xs text-muted-foreground">{environment.orgName}</div>
      </Cell>
      <Cell>
        <Status environment={environment} />
      </Cell>
      <Cell className="font-mono text-xs break-all">{environment.hostname ?? "None"}</Cell>
      <Cell className="max-w-52 truncate">{environment.ownerEmail}</Cell>
      <Cell className="font-mono text-xs">{environment.providerKind}</Cell>
      <Cell className="tabular-nums">{environment.activeGrantCount}</Cell>
      <Cell>
        {environment.lastConnectedAt === null ? (
          "Never"
        ) : (
          <Timestamp value={environment.lastConnectedAt} />
        )}
      </Cell>
      <Cell className="text-right">
        {active && (
          <ConfirmButton
            label="Force unlink"
            accessibleLabel={`Force unlink ${environment.label}`}
            variant="danger"
            title={`Force unlink ${environment.label}?`}
            description="Its tunnel drops now, and every link to it in the organizations you manage is revoked, along with its access grants. Someone has to link the machine again to bring it back."
            successMessage="Environment unlinked"
            onConfirm={() =>
              callAdmin((client) =>
                client.environments.unlink({
                  params: { environmentId: environment.environmentId },
                }),
              )
            }
          />
        )}
      </Cell>
    </tr>
  );
}

export function EnvironmentsPage() {
  const [orgId] = useOrgFilter();
  const { revoked } = route.useSearch();
  const navigate = route.useNavigate();
  const environments = useQuery(environmentsQuery({ orgId, includeRevoked: revoked }));
  return (
    <Page
      title="Environments"
      description="Linked machines. Open one to decide who else may reach it."
      actions={
        <div className="flex h-8 items-center">
          <Checkbox
            label="Show revoked"
            checked={revoked === true}
            onChange={(event) =>
              void navigate({ search: { revoked: event.target.checked || undefined } })
            }
          />
        </div>
      }
    >
      <QueryState query={environments}>
        {(rows) => (
          <Table label="Environments" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>No machine is linked here.</EmptyRow>
            )}
            {rows.map((environment) => (
              <Row key={environment.linkId} environment={environment} />
            ))}
          </Table>
        )}
      </QueryState>
    </Page>
  );
}
