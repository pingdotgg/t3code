import {
  type CabriCodeAdminSamlProvider,
  cabricodeSamlAddresses,
} from "@t3tools/contracts/cabricodeSignIn";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { callSignInAdmin } from "../../lib/adminApi";
import { text } from "../../lib/formFields";
import { samlProvidersQuery } from "../../lib/queries";
import { CopyLink } from "../CopyLink";
import { FormDialog } from "../FormDialog";
import { QueryState } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Field, Input, Textarea } from "../ui/field";
import { Cell, EmptyRow, Table } from "../ui/table";
import { GroupMappings } from "./GroupMappings";
import {
  AvailabilityFields,
  commonSettings,
  DomainsField,
  IdentityFields,
  NewAccountFields,
  NewAccountsOrg,
  NO_ID,
  ProviderName,
  RowActions,
  StatusBadges,
  useAuthOrigin,
} from "./ProviderForm";

const COLUMNS = ["Provider", "Entity ID", "Domains", "New accounts", "Certificate", "Status", ""];

const samlSettings = (fields: FormData) => ({
  ...commonSettings(fields),
  ssoUrl: text(fields, "ssoUrl"),
  certificatePem: text(fields, "certificatePem"),
  groupAttribute: text(fields, "groupAttribute") || null,
});

export const createSamlProvider = (fields: FormData) =>
  callSignInAdmin((client) =>
    client.samlAdmin.create({
      payload: {
        providerId: text(fields, "providerId"),
        entityId: text(fields, "entityId"),
        ...samlSettings(fields),
      },
    }),
  );
export const updateSamlProvider = (providerId: string, fields: FormData) =>
  callSignInAdmin((client) =>
    client.samlAdmin.update({ params: { providerId }, payload: samlSettings(fields) }),
  );
const setSamlProviderEnabled = (providerId: string, enabled: boolean) =>
  callSignInAdmin((client) =>
    client.samlAdmin.update({ params: { providerId }, payload: { enabled } }),
  );
const deleteSamlProvider = (providerId: string) =>
  callSignInAdmin((client) => client.samlAdmin.delete({ params: { providerId } }));

export function SamlProviderFields({
  provider,
}: {
  /** Absent while creating one. */
  readonly provider?: CabriCodeAdminSamlProvider;
}) {
  const authOrigin = useAuthOrigin();
  const [providerId, setProviderId] = useState(provider?.providerId ?? "");
  const addresses = cabricodeSamlAddresses(authOrigin, providerId || NO_ID);
  return (
    <>
      <IdentityFields
        provider={provider}
        maxIdLength={48}
        placeholder="acme-okta"
        onIdChange={setProviderId}
      />
      <fieldset className="flex min-w-0 flex-col gap-3 rounded-lg border bg-muted/40 p-3">
        <legend className="px-1 text-xs font-medium text-muted-foreground">
          Enter at your identity provider
        </legend>
        <CopyLink
          label="SP entity ID"
          url={addresses.spEntityId}
          hint="Also called audience URI, or identifier."
        />
        <CopyLink
          label="ACS URL"
          url={addresses.acsUrl}
          hint="Also called single sign-on URL, or reply URL. It takes the HTTP-POST binding."
        />
        <CopyLink
          label="SP metadata XML URL"
          url={addresses.metadataUrl}
          hint="For providers that read both from a file. It answers once this is saved."
        />
        <p className="text-xs text-muted-foreground">
          Have it sign the assertion or the response with SHA-256, not both, and leave encryption
          off. Okta signs both by default: set Response to Unsigned under its advanced settings.
        </p>
      </fieldset>
      <Field label={provider ? "IdP entity ID (cannot change)" : "IdP entity ID (permanent)"}>
        <Input
          name="entityId"
          className="font-mono"
          defaultValue={provider?.entityId}
          disabled={provider !== undefined}
          required
          maxLength={1024}
          pattern=".*\S.*"
          placeholder="http://www.okta.com/exk1a2b3c"
          autoComplete="off"
        />
      </Field>
      <Field label="IdP single sign-on URL">
        <Input
          name="ssoUrl"
          type="url"
          className="font-mono"
          defaultValue={provider?.ssoUrl}
          required
          maxLength={2048}
          pattern="\s*(https:\/\/[^\s\/?#@]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)([\/?][^\s#]*)?\s*"
          title="An https:// address"
          placeholder="https://acme.okta.com/app/cabricode/exk1a2b3c/sso/saml"
          autoComplete="off"
        />
      </Field>
      <Field label="IdP signing certificate (X.509, PEM)">
        <Textarea
          name="certificatePem"
          className="min-h-32 font-mono text-xs"
          defaultValue={provider?.certificatePem}
          required
          maxLength={16_384}
          placeholder="-----BEGIN CERTIFICATE-----"
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      <DomainsField provider={provider} />
      <p className="text-xs text-muted-foreground">
        The provider's word counts for every address in these domains, so name only those that your
        organization owns.
      </p>
      <NewAccountFields provider={provider} roles={["admin", "member", "viewer"]} />
      <div className="flex flex-col gap-1.5">
        <Field label="Group attribute (optional)">
          <Input
            name="groupAttribute"
            className="font-mono"
            defaultValue={provider?.groupAttribute ?? ""}
            maxLength={256}
            placeholder="groups"
            autoComplete="off"
          />
        </Field>
        <p className="text-xs text-muted-foreground">
          The attribute that lists someone's groups. The mappings below need it. Microsoft Entra ID
          calls it http://schemas.microsoft.com/ws/2008/06/identity/claims/groups.
        </p>
      </div>
      <GroupMappings saved={provider?.groupMappings} />
      <AvailabilityFields provider={provider} />
    </>
  );
}

function SamlRow({ provider }: { readonly provider: CabriCodeAdminSamlProvider }) {
  const { providerId, displayName } = provider;
  return (
    <tr>
      <Cell>
        <ProviderName provider={provider} />
      </Cell>
      <Cell className="min-w-40 font-mono text-xs break-all">{provider.entityId}</Cell>
      <Cell className="font-mono text-xs">{provider.domains.join(", ")}</Cell>
      <Cell>
        <NewAccountsOrg provider={provider} />
      </Cell>
      <Cell className="text-xs text-muted-foreground">
        Expires <Timestamp value={provider.certificateExpiresAt} />
      </Cell>
      <Cell>
        <StatusBadges provider={provider}>
          {provider.groupMappings.length > 0 && provider.groupAttribute === null && (
            <Badge tone="warning">No group attribute</Badge>
          )}
        </StatusBadges>
      </Cell>
      <Cell>
        <RowActions
          provider={provider}
          setEnabled={(enabled) => setSamlProviderEnabled(providerId, enabled)}
          onDelete={() => deleteSamlProvider(providerId)}
          deletedMessage="SAML provider deleted"
        >
          <FormDialog
            label="Edit"
            accessibleLabel={`Edit ${displayName}`}
            size="sm"
            title={`Edit ${displayName}`}
            description="Accounts are linked by the provider ID and entity ID, so another identity provider needs a new entry."
            submitLabel="Save"
            successMessage="SAML provider updated"
            onSubmit={(fields) => updateSamlProvider(providerId, fields)}
          >
            <SamlProviderFields provider={provider} />
          </FormDialog>
        </RowActions>
      </Cell>
    </tr>
  );
}

export function SamlProviders() {
  const providers = useQuery(samlProvidersQuery);
  return (
    <section aria-label="SAML providers" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          SAML 2.0 identity providers people can sign in with. Prefer OpenID Connect where your
          provider offers both.
        </p>
        <FormDialog
          label="Add SAML provider"
          icon={<PlusIcon aria-hidden />}
          variant="primary"
          title="Add a SAML 2.0 provider"
          description="Choose an ID first: the addresses your identity provider asks for depend on it."
          successMessage="SAML provider added"
          onSubmit={createSamlProvider}
        >
          <SamlProviderFields />
        </FormDialog>
      </div>
      <Alert role="note">
        Sign-ins start here, on the sign-in page of the dashboard or an app. One that starts at the
        identity provider, from a tile on its own page, is refused: nothing shows that the person in
        that browser asked for it.
      </Alert>
      <QueryState query={providers}>
        {(rows) => (
          <Table label="SAML providers" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>No SAML provider yet.</EmptyRow>
            )}
            {rows.map((provider) => (
              <SamlRow key={provider.providerId} provider={provider} />
            ))}
          </Table>
        )}
      </QueryState>
    </section>
  );
}
