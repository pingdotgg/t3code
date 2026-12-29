import { useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useOrgFilter } from "../../lib/admin";
import { callAdmin, isForbidden } from "../../lib/adminApi";
import { text } from "../../lib/formFields";
import { scimTokensQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { CopyLink } from "../CopyLink";
import { FormDialog } from "../FormDialog";
import { HolderName, holderOf, HolderSelect } from "../integrations/Holder";
import { type NewSecret, SecretNotice } from "../integrations/SecretNotice";
import { QueryState } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { NameField } from "../ui/field";
import { Cell, EmptyRow, Table } from "../ui/table";

const COLUMNS = ["Name", "Token", "Scope", "Last used", "Status", ""];

export const createScimToken = (fields: FormData) =>
  callAdmin((client) =>
    client.scimTokens.create({ payload: { orgId: holderOf(fields), name: text(fields, "name") } }),
  );
export const revokeScimToken = (tokenId: string) =>
  callAdmin((client) => client.scimTokens.revoke({ params: { tokenId } }));

export function ScimTokenFields() {
  return (
    <>
      <NameField />
      <HolderSelect />
      <p className="text-xs text-muted-foreground">
        A token for one organization adds and removes that organization's members. One for the whole
        instance manages every account. Only an organization's owners can create its tokens.
      </p>
    </>
  );
}

export function ScimTokens() {
  const [orgId] = useOrgFilter();
  const query = useQuery(scimTokensQuery(orgId));
  const [created, setCreated] = useState<NewSecret>();
  // The server knows who owns what, and decides.
  if (isForbidden(query.error)) {
    return (
      <Alert role="note">
        Only an organization's owners can manage its SCIM tokens, because a token decides who is in
        the organization. Ask an owner to set up provisioning.
      </Alert>
    );
  }
  return (
    <section aria-label="SCIM provisioning" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          Let your identity provider add people and put them in groups. Whoever it deactivates loses
          access at once.
        </p>
        <FormDialog
          label="Create SCIM token"
          icon={<PlusIcon aria-hidden />}
          variant="primary"
          title="Create a SCIM token"
          description="You get the token itself once it is created."
          successMessage="SCIM token created"
          onSubmit={createScimToken}
          onSaved={({ token, secret }) => setCreated({ label: `Token ${token.name}`, secret })}
        >
          <ScimTokenFields />
        </FormDialog>
      </div>
      {created && (
        <SecretNotice
          shown={created}
          hint="Paste it into your identity provider as the API token (Okta) or secret token (Entra ID)."
          onDismiss={() => setCreated(undefined)}
        />
      )}
      <QueryState query={query}>
        {({ tokens, scimBaseUrl }) => (
          <>
            <CopyLink
              label="SCIM base URL"
              url={scimBaseUrl}
              hint="Okta: SCIM connector base URL, with userName as the unique identifier and HTTP Header authentication. Microsoft Entra ID: Tenant URL, with userName mapped to the email address."
            />
            <Table label="SCIM tokens" columns={COLUMNS}>
              {tokens.length === 0 && <EmptyRow columns={COLUMNS.length}>No token yet.</EmptyRow>}
              {tokens.map((token) => (
                <tr key={token.id}>
                  <Cell className="font-medium">{token.name}</Cell>
                  <Cell>
                    <Badge mono>{token.tokenPrefix}…</Badge>
                  </Cell>
                  <Cell>
                    <HolderName orgId={token.orgId} />
                  </Cell>
                  <Cell className="text-muted-foreground">
                    {token.lastUsedAt === null ? "Never" : <Timestamp value={token.lastUsedAt} />}
                  </Cell>
                  <Cell>
                    {token.revokedAt === null ? (
                      <Badge tone="success" dot>
                        Active
                      </Badge>
                    ) : (
                      <Badge dot>Revoked</Badge>
                    )}
                  </Cell>
                  <Cell className="text-right">
                    {token.revokedAt === null && (
                      <ConfirmButton
                        label="Revoke"
                        accessibleLabel={`Revoke ${token.name}`}
                        variant="danger"
                        title={`Revoke ${token.name}?`}
                        description="Your identity provider can no longer add or remove people with it. Nobody loses access. This cannot be undone."
                        successMessage="SCIM token revoked"
                        onConfirm={() => revokeScimToken(token.id)}
                      />
                    )}
                  </Cell>
                </tr>
              ))}
            </Table>
          </>
        )}
      </QueryState>
    </section>
  );
}
