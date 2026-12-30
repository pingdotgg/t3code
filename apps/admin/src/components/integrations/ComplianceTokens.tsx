import type { CabriCodeAdminToken } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeAdminTokenScope } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeValidationError } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import * as DateTime from "effect/DateTime";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useOrgFilter } from "../../lib/admin";
import { callAdmin } from "../../lib/adminApi";
import { text } from "../../lib/formFields";
import { adminTokensQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { QueryState } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Badge } from "../ui/badge";
import { Checkbox, Field, Input, LABEL, NameField } from "../ui/field";
import { Cell, EmptyRow, Table } from "../ui/table";
import { HolderName, holderOf, HolderSelect } from "./Holder";
import { type NewSecret, SecretNotice } from "./SecretNotice";

const COLUMNS = ["Name", "Token", "Scope", "May read", "Expires", "Last used", "Status", ""];
const READS: Record<CabriCodeAdminTokenScope, string> = {
  "audit:read": "Audit logs and their export",
  "environments:read": "Environments",
  "members:read": "Organizations and members",
  "policies:read": "Policies, MCP servers, appearance, and skills",
  "usage:read": "Usage analytics and their export",
};

export const createToken = async (fields: FormData) => {
  const chosen = fields.getAll("scopes");
  const scopes = CabriCodeAdminTokenScope.literals.filter((scope) => chosen.includes(scope));
  if (scopes.length === 0) {
    throw new CabriCodeValidationError({ detail: "Choose at least one thing the token may read." });
  }
  const days = text(fields, "expiresInDays");
  return callAdmin((client) =>
    client.adminTokens.create({
      payload: {
        orgId: holderOf(fields),
        name: text(fields, "name"),
        scopes,
        expiresInDays: days === "" ? null : Number(days),
      },
    }),
  );
};
export const revokeToken = (tokenId: string) =>
  callAdmin((client) => client.adminTokens.revoke({ params: { tokenId } }));

export function TokenFields() {
  return (
    <>
      <NameField />
      <HolderSelect />
      <fieldset className="flex flex-col gap-2">
        <legend className={`${LABEL} mb-2`}>May read</legend>
        {CabriCodeAdminTokenScope.literals.map((scope) => (
          <Checkbox
            key={scope}
            name="scopes"
            value={scope}
            defaultChecked={scope === "audit:read"}
            label={READS[scope]}
          />
        ))}
      </fieldset>
      <div className="flex flex-col gap-1.5">
        <Field label="Expires after, in days">
          <Input name="expiresInDays" type="number" min={1} max={3650} defaultValue={90} />
        </Field>
        <p className="text-xs text-muted-foreground">
          Leave it empty for a token that works until you revoke it.
        </p>
      </div>
    </>
  );
}

function Status({
  token: { revokedAt, expiresAt },
  asOf,
}: {
  readonly token: CabriCodeAdminToken;
  readonly asOf: number;
}) {
  if (revokedAt !== null) return <Badge dot>Revoked</Badge>;
  if (expiresAt !== null && DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt)) <= asOf) {
    return (
      <Badge tone="warning" dot>
        Expired
      </Badge>
    );
  }
  return (
    <Badge tone="success" dot>
      Active
    </Badge>
  );
}

export function ComplianceTokens() {
  const [orgId] = useOrgFilter();
  const tokens = useQuery(adminTokensQuery(orgId));
  const [created, setCreated] = useState<NewSecret>();
  return (
    <section aria-label="Compliance tokens" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          Let a compliance tool read the admin API without an account. A token changes nothing, and
          keeps working when whoever created it leaves.
        </p>
        <FormDialog
          label="Create token"
          icon={<PlusIcon aria-hidden />}
          variant="primary"
          title="Create a compliance token"
          description="You get the token itself once it is created."
          successMessage="Token created"
          onSubmit={createToken}
          onSaved={({ adminToken, token }) =>
            setCreated({ label: `Token ${adminToken.name}`, secret: token })
          }
        >
          <TokenFields />
        </FormDialog>
      </div>
      {created && (
        <SecretNotice
          shown={created}
          hint="Send it as “Authorization: Bearer …” with each request."
          onDismiss={() => setCreated(undefined)}
        />
      )}
      <QueryState query={tokens}>
        {(rows) => (
          <Table label="Compliance tokens" columns={COLUMNS}>
            {rows.length === 0 && <EmptyRow columns={COLUMNS.length}>No token yet.</EmptyRow>}
            {rows.map((token) => (
              <tr key={token.id}>
                <Cell className="font-medium">{token.name}</Cell>
                <Cell>
                  <Badge mono>{token.tokenPrefix}…</Badge>
                </Cell>
                <Cell>
                  <HolderName orgId={token.orgId} />
                </Cell>
                <Cell>
                  <div className="flex flex-wrap gap-1">
                    {token.scopes.map((scope) => (
                      <Badge key={scope} mono>
                        {scope}
                      </Badge>
                    ))}
                  </div>
                </Cell>
                {[token.expiresAt, token.lastUsedAt].map((at, index) => (
                  <Cell key={COLUMNS[index + 4]} className="text-muted-foreground">
                    {at === null ? "Never" : <Timestamp value={at} />}
                  </Cell>
                ))}
                <Cell>
                  <Status token={token} asOf={tokens.dataUpdatedAt} />
                </Cell>
                <Cell className="text-right">
                  {token.revokedAt === null && (
                    <ConfirmButton
                      label="Revoke"
                      accessibleLabel={`Revoke ${token.name}`}
                      variant="danger"
                      title={`Revoke ${token.name}?`}
                      description="Whatever uses it is refused from now on. This cannot be undone."
                      successMessage="Token revoked"
                      onConfirm={() => revokeToken(token.id)}
                    />
                  )}
                </Cell>
              </tr>
            ))}
          </Table>
        )}
      </QueryState>
    </section>
  );
}
