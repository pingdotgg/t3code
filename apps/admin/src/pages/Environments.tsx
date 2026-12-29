import { Dialog } from "@base-ui/react/dialog";
import type {
  CabriCodeAdminEnvironment,
  CabriCodePolicyCompliance,
} from "@t3tools/contracts/cabricodeAdmin";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { ConfirmButton } from "../components/ConfirmButton";
import { FormDialog } from "../components/FormDialog";
import { GrantsPanel } from "../components/GrantsPanel";
import { TEXT_LINK, UserLink } from "../components/links";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { Timestamp } from "../components/Timestamp";
import { Badge, type Tone } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { DIALOG_BACKDROP, DIALOG_DESCRIPTION, DIALOG_TITLE } from "../components/ui/dialog-styles";
import { Checkbox } from "../components/ui/field";
import { Select } from "../components/ui/select";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { OWNERSHIP_MODES, POLICY_COMPLIANCE } from "../lib/access";
import { useAdmin, useOrgFilter } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { environmentsQuery, membersQuery } from "../lib/queries";

const COLUMNS = ["Environment", "Connection", "Machine", "Policy", "Owner", "Grants", ""];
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

const COMPLIANCE_TONES: Record<CabriCodePolicyCompliance, Tone> = {
  compliant: "success",
  drift: "warning",
  unmanaged: "danger",
  unknown: "neutral",
  no_policy: "neutral",
};
const labelOf = <Value extends string>(
  options: ReadonlyArray<{ readonly value: Value; readonly label: string }>,
  value: Value,
) => options.find((option) => option.value === value)!.label;

function Machine({ environment }: { readonly environment: CabriCodeAdminEnvironment }) {
  const { hostname, serverVersion, osPlatform, activeProviders, lastHeartbeatAt } = environment;
  if (lastHeartbeatAt === null) return <span className="text-muted-foreground">Not reported</span>;
  return (
    <>
      <div className="max-w-48 truncate">{hostname ?? "Unnamed"}</div>
      <div className="font-mono text-xs whitespace-nowrap text-muted-foreground">
        {serverVersion} · {osPlatform}
      </div>
      <ul aria-label="Providers" className="mt-1 flex w-48 flex-wrap gap-1">
        {activeProviders.map((provider) => (
          <li key={provider} className="flex">
            <Badge mono>{provider}</Badge>
          </li>
        ))}
      </ul>
    </>
  );
}

function Policy({ environment }: { readonly environment: CabriCodeAdminEnvironment }) {
  const { policyCompliance, policyFingerprint, expectedPolicyFingerprint } = environment;
  return (
    <>
      <Badge tone={COMPLIANCE_TONES[policyCompliance]}>
        {labelOf(POLICY_COMPLIANCE, policyCompliance)}
      </Badge>
      {policyCompliance === "drift" && (
        <dl className="mt-1 grid grid-cols-[auto_auto] justify-start gap-x-2 text-xs text-muted-foreground">
          <dt>Loaded</dt>
          <dd className="font-mono">{policyFingerprint}</dd>
          <dt>Expected</dt>
          <dd className="font-mono">{expectedPolicyFingerprint}</dd>
        </dl>
      )}
    </>
  );
}

function OwnershipFields({ environment }: { readonly environment: CabriCodeAdminEnvironment }) {
  const { userId } = useAdmin();
  // As the dialog opened: the row changes under it while a saved one closes.
  const [initial] = useState(environment);
  const members = useQuery(membersQuery(initial.orgId));
  const heirs = (members.data ?? []).filter(
    (member) =>
      !member.banned &&
      (member.role === "owner" || member.role === "admin") &&
      // Nobody can take someone else's machine for themselves.
      member.userId !== userId &&
      member.userId !== initial.ownerUserId,
  );
  return (
    <>
      <Select
        label="Ownership"
        name="ownershipMode"
        options={OWNERSHIP_MODES}
        defaultValue={initial.ownershipMode}
      />
      <Select
        label="Owner"
        name="ownerUserId"
        options={[
          { value: initial.ownerUserId, label: initial.ownerEmail },
          ...heirs.map((member) => ({ value: member.userId, label: member.email })),
        ]}
        defaultValue={initial.ownerUserId}
      />
      <p className="text-xs text-muted-foreground">
        {members.isError
          ? "Could not load the members, so the owner cannot be changed now."
          : "Only the organization's other owners and admins can take it over. Whoever has it now is disconnected, and everyone else keeps their access."}
      </p>
    </>
  );
}

function OwnershipDialog({ environment }: { readonly environment: CabriCodeAdminEnvironment }) {
  const { orgId, environmentId, label } = environment;
  return (
    <FormDialog
      label="Ownership"
      size="sm"
      accessibleLabel={`Ownership of ${label}`}
      title={`Ownership of ${label}`}
      description="An org-owned machine goes to another owner or admin when its owner leaves. A personal one stops working here."
      submitLabel="Save"
      successMessage="Ownership updated"
      onSubmit={(fields) =>
        callAdmin((client) =>
          client.environments.updateOwnership({
            params: { orgId, environmentId },
            payload: {
              ownershipMode: fields.get("ownershipMode") === "org" ? "org" : "personal",
              ownerUserId: String(fields.get("ownerUserId")),
            },
          }),
        )
      }
    >
      <OwnershipFields environment={environment} />
    </FormDialog>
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
              <p className="font-mono text-xs break-all text-muted-foreground">
                {environment.tunnelHostname ?? environment.providerKind}
              </p>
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
        <div className="text-xs text-muted-foreground">
          {environment.lastConnectedAt === null ? (
            "Never connected"
          ) : (
            <Timestamp value={environment.lastConnectedAt} />
          )}
        </div>
      </Cell>
      <Cell>
        <Machine environment={environment} />
      </Cell>
      <Cell>
        <Policy environment={environment} />
      </Cell>
      <Cell>
        <div className="max-w-52 truncate">
          <UserLink email={environment.ownerEmail} />
        </div>
        <div className="mt-1 flex items-center gap-2 text-xs whitespace-nowrap">
          <Badge>{labelOf(OWNERSHIP_MODES, environment.ownershipMode)}</Badge>
          <Link
            to="/audit-logs"
            search={{ org: environment.orgId, targetType: "environment" }}
            aria-label={`Audit logs of the environments of ${environment.orgName}`}
            className={TEXT_LINK}
          >
            Audit logs
          </Link>
        </div>
      </Cell>
      <Cell className="tabular-nums">{environment.activeGrantCount}</Cell>
      <Cell>
        {active && (
          <div className="flex justify-end gap-2">
            <OwnershipDialog environment={environment} />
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
          </div>
        )}
      </Cell>
    </tr>
  );
}

export function EnvironmentsPage() {
  const [orgId] = useOrgFilter();
  const { revoked, policy, ownership } = route.useSearch();
  const navigate = route.useNavigate();
  const narrow = (filter: Partial<ReturnType<typeof route.useSearch>>) =>
    void navigate({ search: (current) => ({ ...current, ...filter }) });
  const environments = useQuery(
    environmentsQuery({
      orgId,
      includeRevoked: revoked,
      policyCompliance: policy,
      ownershipMode: ownership,
    }),
  );
  return (
    <Page
      title="Environments"
      description="Linked machines. Open one to decide who else may reach it."
      actions={
        <div className="flex flex-wrap items-end gap-3">
          <Select
            label="Policy compliance"
            className="w-40"
            options={[{ value: null, label: "Any" }, ...POLICY_COMPLIANCE]}
            value={policy ?? null}
            onChange={(next) => narrow({ policy: next ?? undefined })}
          />
          <Select
            label="Ownership"
            className="w-36"
            options={[{ value: null, label: "Any" }, ...OWNERSHIP_MODES]}
            value={ownership ?? null}
            onChange={(next) => narrow({ ownership: next ?? undefined })}
          />
          <div className="flex h-8 items-center">
            <Checkbox
              label="Show revoked"
              checked={revoked === true}
              onChange={(event) => narrow({ revoked: event.target.checked || undefined })}
            />
          </div>
        </div>
      }
    >
      <QueryState query={environments}>
        {(rows) => (
          <Table label="Environments" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>
                {policy || ownership
                  ? "No machine matches these filters."
                  : "No machine is linked here."}
              </EmptyRow>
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
