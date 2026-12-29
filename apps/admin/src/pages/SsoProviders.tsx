import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeAdminSsoProvider } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Redacted from "effect/Redacted";
import { PlusIcon } from "lucide-react";

import { ConfirmButton } from "../components/ConfirmButton";
import { FormDialog } from "../components/FormDialog";
import { Page } from "../components/Page";
import { ErrorNotice, QueryState } from "../components/QueryState";
import { GroupMappings, groupMappingsOf } from "../components/sso/GroupMappings";
import { ScimTokens } from "../components/sso/ScimTokens";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox, Field, Input, NameField } from "../components/ui/field";
import { Select } from "../components/ui/select";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { Tab, TabList } from "../components/ui/tabs";
import { toast } from "../components/ui/toast";
import { ORG_ROLES } from "../lib/access";
import { useAdmin } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { list, rawText, text } from "../lib/formFields";
import { orgsQuery, ssoProvidersQuery } from "../lib/queries";

const COLUMNS = ["Provider", "Issuer", "Domains", "New accounts", "Status", ""];
const DEFAULT_ROLES = ORG_ROLES.filter(({ value }) => value === "member" || value === "admin");

/** What a provider keeps editable. A blank secret stays out, which leaves the stored one alone. */
const providerSettings = (fields: FormData) => {
  const orgId = text(fields, "autoProvisionOrgId");
  return {
    displayName: text(fields, "displayName"),
    clientId: text(fields, "clientId"),
    scopes: list(fields, "scopes"),
    domains: list(fields, "domains").map((domain) => domain.toLowerCase()),
    trustEmailClaim: fields.has("trustEmailClaim"),
    autoProvisionOrgId: orgId === "" ? null : CabriCodeOrgId.make(orgId),
    defaultRole: text(fields, "defaultRole") === "admin" ? ("admin" as const) : ("member" as const),
    enabled: fields.has("enabled"),
    enforceSso: fields.has("enforceSso"),
    groupClaim: text(fields, "groupClaim"),
    groupMappings: groupMappingsOf(fields),
  };
};

export const createProvider = (fields: FormData) =>
  callAdmin((client) =>
    client.ssoProviders.create({
      payload: {
        providerId: text(fields, "providerId"),
        issuer: text(fields, "issuer"),
        clientSecret: Redacted.make(rawText(fields, "clientSecret")),
        ...providerSettings(fields),
      },
    }),
  );

export const updateProvider = (providerId: string, fields: FormData) => {
  const clientSecret = rawText(fields, "clientSecret");
  return callAdmin((client) =>
    client.ssoProviders.update({
      params: { providerId },
      payload: {
        ...providerSettings(fields),
        ...(clientSecret !== "" && { clientSecret: Redacted.make(clientSecret) }),
      },
    }),
  );
};

export const setProviderEnabled = (providerId: string, enabled: boolean) =>
  callAdmin((client) =>
    client.ssoProviders.update({ params: { providerId }, payload: { enabled } }),
  );

export const deleteProvider = (providerId: string) =>
  callAdmin((client) => client.ssoProviders.delete({ params: { providerId } }));

/** The patterns say what the contract accepts, so that the browser can point at the field. */
export function ProviderFields({
  provider,
}: {
  /** Absent while creating one. */
  readonly provider?: CabriCodeAdminSsoProvider;
}) {
  const orgs = useQuery(orgsQuery);
  return (
    <>
      <NameField label="Display name" name="displayName" defaultValue={provider?.displayName} />
      <Field label={provider ? "Provider ID (cannot change)" : "Provider ID (permanent)"}>
        <Input
          name="providerId"
          className="font-mono"
          defaultValue={provider?.providerId}
          disabled={provider !== undefined}
          required
          maxLength={64}
          pattern="(?!credential$)[a-z0-9][a-z0-9\-]*"
          title="Lowercase letters, digits and dashes. “credential” is reserved."
          placeholder="acme-entra"
          autoComplete="off"
        />
      </Field>
      <Field label={provider ? "Issuer (cannot change)" : "Issuer (permanent)"}>
        <Input
          name="issuer"
          type="url"
          className="font-mono"
          defaultValue={provider?.issuer}
          disabled={provider !== undefined}
          required
          maxLength={2048}
          pattern="\s*(https:\/\/[^\s\/?#@]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)(\/[^\s?#]*)?\s*"
          title="An https:// address without a query"
          placeholder="https://login.example.com"
          autoComplete="off"
        />
      </Field>
      <Field label="Client ID">
        <Input
          name="clientId"
          className="font-mono"
          defaultValue={provider?.clientId}
          required
          maxLength={512}
          pattern=".*\S.*"
          autoComplete="off"
        />
      </Field>
      <Field
        label={
          provider?.hasClientSecret ? "Client secret (leave blank to keep it)" : "Client secret"
        }
      >
        <Input
          name="clientSecret"
          type="password"
          required={provider === undefined}
          maxLength={4096}
          autoComplete="new-password"
        />
      </Field>
      <Field label="Scopes, separated by commas">
        <Input
          name="scopes"
          className="font-mono"
          defaultValue={(provider?.scopes ?? ["openid", "email", "profile"]).join(", ")}
          required
          pattern="[\s,]*[\x21-\x2B\x2D-\x7E]+([\s,]+[\x21-\x2B\x2D-\x7E]+)*[\s,]*"
          title="For example openid, email, profile"
          autoComplete="off"
        />
      </Field>
      <Field label="Email domains that may sign in, separated by commas">
        <Input
          name="domains"
          className="font-mono"
          defaultValue={provider?.domains.join(", ")}
          required
          pattern="[\s,]*[a-zA-Z0-9\-]+(\.[a-zA-Z0-9\-]+)+([\s,]+[a-zA-Z0-9\-]+(\.[a-zA-Z0-9\-]+)+)*[\s,]*"
          title="For example example.com, example.org"
          placeholder="example.com"
          autoComplete="off"
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <Select
          label="Add new accounts to"
          name="autoProvisionOrgId"
          defaultValue={provider?.autoProvisionOrgId ?? null}
          options={[
            { value: null, label: "No organization" },
            ...(orgs.data ?? []).map(({ id, name }) => ({ value: id, label: name })),
          ]}
        />
        <Select
          label="Role in it"
          name="defaultRole"
          defaultValue={provider?.defaultRole ?? "member"}
          options={DEFAULT_ROLES}
        />
      </div>
      {orgs.isError && <ErrorNotice error={orgs.error} />}
      <div className="flex flex-col gap-1.5">
        <Field label="Group claim">
          <Input
            name="groupClaim"
            className="font-mono"
            defaultValue={provider?.groupClaim ?? "groups"}
            required
            maxLength={256}
            pattern=".*\S.*"
            autoComplete="off"
          />
        </Field>
        <p className="text-xs text-muted-foreground">
          The claim that lists someone's groups. Microsoft Entra ID sends the groups' object IDs
          there, not their names.
        </p>
      </div>
      <GroupMappings saved={provider?.groupMappings} />
      <div className="flex flex-col gap-1">
        <Checkbox
          name="trustEmailClaim"
          defaultChecked={provider?.trustEmailClaim}
          label="Trust email addresses the provider does not mark as verified"
        />
        <p className="pl-6 text-xs text-muted-foreground">
          Microsoft Entra ID needs this, because it never says whether an address is verified. Turn
          it on only for a provider whose administrators alone decide which address an account has:
          otherwise someone could sign in as another person.
        </p>
      </div>
      <Checkbox
        name="enabled"
        defaultChecked={provider?.enabled ?? true}
        label="Enabled: offer it on the sign-in page"
      />
      <div className="flex flex-col gap-1">
        <Checkbox
          name="enforceSso"
          defaultChecked={provider?.enforceSso}
          label="Enforce SSO for these domains"
        />
        <p className="pl-6 text-xs text-muted-foreground">
          While the provider is enabled, nobody with an address in its domains can sign in or sign
          up with a password. Superadmins keep password access, to get back in when the provider
          fails. This dashboard takes only passwords, so organization owners and admins in these
          domains can no longer open it.
        </p>
      </div>
    </>
  );
}

function ProviderActions({ provider }: { readonly provider: CabriCodeAdminSsoProvider }) {
  const { providerId, displayName, enabled } = provider;
  const toggle = useMutation({
    mutationFn: () => setProviderEnabled(providerId, !enabled),
    onSuccess: () => toast.success(`${displayName} ${enabled ? "disabled" : "enabled"}`),
  });
  return (
    <>
      <div className="flex justify-end gap-2">
        <Button
          size="sm"
          aria-label={`${enabled ? "Disable" : "Enable"} ${displayName}`}
          disabled={toggle.isPending}
          onClick={() => toggle.mutate()}
        >
          {enabled ? "Disable" : "Enable"}
        </Button>
        <FormDialog
          label="Edit"
          accessibleLabel={`Edit ${displayName}`}
          size="sm"
          title={`Edit ${displayName}`}
          description="Accounts are linked by the provider ID and issuer, so another issuer needs a new provider."
          submitLabel="Save"
          successMessage="SSO provider updated"
          onSubmit={(fields) => updateProvider(providerId, fields)}
        >
          <ProviderFields provider={provider} />
        </FormDialog>
        <ConfirmButton
          label="Delete"
          accessibleLabel={`Delete ${displayName}`}
          variant="danger"
          title={`Delete ${displayName}?`}
          description="Every account linked through it loses that link. Someone without a password can no longer sign in until you reset theirs. To pause it instead, disable it."
          successMessage="SSO provider deleted"
          onConfirm={() => deleteProvider(providerId)}
        />
      </div>
      {toggle.isError && (
        <div className="pt-2">
          <ErrorNotice error={toggle.error} />
        </div>
      )}
    </>
  );
}

function ProviderList() {
  const providers = useQuery(ssoProvidersQuery);
  const orgs = useQuery(orgsQuery);
  return (
    <section aria-label="OIDC providers" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          OpenID Connect providers people can sign in with.
        </p>
        <FormDialog
          label="Add provider"
          icon={<PlusIcon aria-hidden />}
          variant="primary"
          title="Add an OpenID Connect provider"
          description="Register CabriCode with the provider first: it gives you the client ID and secret."
          successMessage="SSO provider added"
          onSubmit={createProvider}
        >
          <ProviderFields />
        </FormDialog>
      </div>
      <Alert role="note">
        Single sign-on covers signing in to the web, desktop and mobile apps. This dashboard only
        takes a password, on purpose: it is how you get back in when a provider is down or set up
        wrong. Keep a password on at least one superadmin account.
      </Alert>
      <QueryState query={providers}>
        {(rows) => (
          <Table label="Single sign-on providers" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>
                No provider yet. Everyone signs in with a password.
              </EmptyRow>
            )}
            {rows.map((provider) => (
              <tr key={provider.providerId}>
                <Cell>
                  <div className="font-medium">{provider.displayName}</div>
                  <div className="font-mono text-xs text-muted-foreground">
                    {provider.providerId}
                  </div>
                </Cell>
                <Cell className="min-w-40 font-mono text-xs break-all">{provider.issuer}</Cell>
                <Cell className="font-mono text-xs">{provider.domains.join(", ")}</Cell>
                <Cell>
                  {provider.autoProvisionOrgId === null ? (
                    <span className="text-muted-foreground">No organization</span>
                  ) : (
                    <>
                      <div>
                        {orgs.data?.find(({ id }) => id === provider.autoProvisionOrgId)?.name ??
                          provider.autoProvisionOrgId}
                      </div>
                      <div className="text-xs text-muted-foreground">as {provider.defaultRole}</div>
                    </>
                  )}
                </Cell>
                <Cell>
                  <div className="flex flex-wrap gap-1">
                    <Badge tone={provider.enabled ? "success" : "neutral"}>
                      {provider.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                    <Badge tone={provider.hasClientSecret ? "neutral" : "danger"}>
                      {provider.hasClientSecret ? "Secret set" : "No secret"}
                    </Badge>
                    {provider.enforceSso && (
                      <Badge tone={provider.enabled ? "warning" : "neutral"}>SSO enforced</Badge>
                    )}
                    {provider.groupMappings.length > 0 && (
                      <Badge>
                        {provider.groupMappings.length} group mapping
                        {provider.groupMappings.length > 1 && "s"}
                      </Badge>
                    )}
                    {provider.trustEmailClaim && (
                      <Badge tone="warning">Trusts unverified email</Badge>
                    )}
                  </div>
                </Cell>
                <Cell>
                  <ProviderActions provider={provider} />
                </Cell>
              </tr>
            ))}
          </Table>
        )}
      </QueryState>
    </section>
  );
}

export function SsoProvidersPage() {
  const { isSuperadmin } = useAdmin();
  return (
    <Page
      title="Single sign-on"
      description={
        isSuperadmin
          ? "Connect identity providers for signing in and for provisioning."
          : "Connect your identity provider to add and remove your organization's people."
      }
    >
      {isSuperadmin ? (
        <Tabs.Root defaultValue="oidc">
          <TabList>
            <Tab value="oidc">OIDC providers</Tab>
            <Tab value="scim">SCIM provisioning</Tab>
          </TabList>
          <Tabs.Panel value="oidc" keepMounted>
            <ProviderList />
          </Tabs.Panel>
          {/* Mounted throughout, so that a look at the other tab does not lose a new token. */}
          <Tabs.Panel value="scim" keepMounted>
            <ScimTokens />
          </Tabs.Panel>
        </Tabs.Root>
      ) : (
        <ScimTokens />
      )}
    </Page>
  );
}
