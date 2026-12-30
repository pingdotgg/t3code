import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeAdminSsoProvider } from "@t3tools/contracts/cabricodeAdmin";
import { useQuery } from "@tanstack/react-query";
import * as Redacted from "effect/Redacted";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { CopyLink } from "../components/CopyLink";
import { FormDialog } from "../components/FormDialog";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { GroupMappings } from "../components/sso/GroupMappings";
import { OIDC_PRESETS, type OidcPreset } from "../components/sso/oidcPresets";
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
} from "../components/sso/ProviderForm";
import { SamlProviders } from "../components/sso/SamlProviders";
import { ScimTokens } from "../components/sso/ScimTokens";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox, Field, Input } from "../components/ui/field";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { Tab, TabList } from "../components/ui/tabs";
import { useAdmin } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { list, rawText, text } from "../lib/formFields";
import { ssoProvidersQuery } from "../lib/queries";

const COLUMNS = ["Provider", "Issuer", "Domains", "New accounts", "Status", ""];

/** What a provider keeps editable. A blank secret stays out, which leaves the stored one alone. */
const providerSettings = (fields: FormData) => {
  const { defaultRole, ...common } = commonSettings(fields);
  return {
    ...common,
    defaultRole: defaultRole === "admin" ? ("admin" as const) : ("member" as const),
    clientId: text(fields, "clientId"),
    scopes: list(fields, "scopes"),
    trustEmailClaim: fields.has("trustEmailClaim"),
    groupClaim: text(fields, "groupClaim"),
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

function PresetBar({
  preset,
  onPick,
}: {
  readonly preset: OidcPreset | undefined;
  readonly onPick: (preset: OidcPreset) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div role="group" aria-label="Fill in for" className="flex flex-wrap gap-2">
        {OIDC_PRESETS.map((offered) => (
          <Button
            key={offered.id}
            size="sm"
            aria-pressed={offered === preset}
            data-pressed={offered === preset ? "" : undefined}
            className="data-pressed:border-primary"
            onClick={() => onPick(offered)}
          >
            {offered.name}
          </Button>
        ))}
      </div>
      {preset ? (
        <ol className="flex list-decimal flex-col gap-1 pl-4 text-xs text-muted-foreground">
          {preset.tips.map((tip) => (
            <li key={tip}>{tip}</li>
          ))}
        </ol>
      ) : (
        <p className="text-xs text-muted-foreground">
          Pick yours to fill in what it needs, or type the values yourself.
        </p>
      )}
    </div>
  );
}

export function ProviderFields({
  provider,
}: {
  /** Absent while creating one. */
  readonly provider?: CabriCodeAdminSsoProvider;
}) {
  const authOrigin = useAuthOrigin();
  const [providerId, setProviderId] = useState(provider?.providerId ?? "");
  const [preset, setPreset] = useState<OidcPreset>();
  const { issuer, scopes, groupClaim, trustEmailClaim } = preset ?? provider ?? {};
  return (
    <>
      {provider === undefined && <PresetBar preset={preset} onPick={setPreset} />}
      <IdentityFields
        provider={provider}
        maxIdLength={64}
        placeholder="acme-entra"
        onIdChange={setProviderId}
      />
      <CopyLink
        label="Redirect URI"
        url={`${authOrigin}/api/auth/callback/${providerId || NO_ID}`}
        hint="Register it with the provider exactly like this. It contains the provider ID."
      />
      <Field label={provider ? "Issuer (cannot change)" : "Issuer (permanent)"}>
        {/* Another preset starts these over; what was typed elsewhere stays. */}
        <Input
          key={preset?.id}
          name="issuer"
          type="url"
          className="font-mono"
          defaultValue={issuer}
          disabled={provider !== undefined}
          required
          maxLength={2048}
          pattern="\s*(https:\/\/[^\s\/?#@{}]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)(\/[^\s?#{}]*)?\s*"
          title="An https:// address without a query, with the parts in braces replaced"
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
          key={preset?.id}
          name="scopes"
          className="font-mono"
          defaultValue={(scopes ?? ["openid", "email", "profile"]).join(", ")}
          required
          pattern="[\s,]*[\x21-\x2B\x2D-\x7E]+([\s,]+[\x21-\x2B\x2D-\x7E]+)*[\s,]*"
          title="For example openid, email, profile"
          autoComplete="off"
        />
      </Field>
      <DomainsField provider={provider} />
      <NewAccountFields provider={provider} roles={["admin", "member"]} />
      <div className="flex flex-col gap-1.5">
        <Field label="Group claim">
          <Input
            key={preset?.id}
            name="groupClaim"
            className="font-mono"
            defaultValue={groupClaim ?? "groups"}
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
          key={preset?.id}
          name="trustEmailClaim"
          defaultChecked={trustEmailClaim}
          label="Trust email addresses the provider does not mark as verified"
        />
        <p className="pl-6 text-xs text-muted-foreground">
          Microsoft Entra ID needs this, because it never says whether an address is verified. Turn
          it on only for a provider whose administrators alone decide which address an account has:
          otherwise someone could sign in as another person.
        </p>
      </div>
      <AvailabilityFields provider={provider} />
    </>
  );
}

function ProviderActions({ provider }: { readonly provider: CabriCodeAdminSsoProvider }) {
  const { providerId, displayName } = provider;
  return (
    <RowActions
      provider={provider}
      setEnabled={(enabled) => setProviderEnabled(providerId, enabled)}
      onDelete={() => deleteProvider(providerId)}
      deletedMessage="SSO provider deleted"
    >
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
    </RowActions>
  );
}

function ProviderList() {
  const providers = useQuery(ssoProvidersQuery);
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
          description="Register CabriCode with the provider first, under the redirect URI below: it gives you the client ID and secret."
          successMessage="SSO provider added"
          onSubmit={createProvider}
        >
          <ProviderFields />
        </FormDialog>
      </div>
      <Alert role="note">
        Single sign-on covers this dashboard and the web, desktop and mobile apps. A superadmin's
        password always works too: it is how you get back in when a provider is down or set up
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
                  <ProviderName provider={provider} />
                </Cell>
                <Cell className="min-w-40 font-mono text-xs break-all">{provider.issuer}</Cell>
                <Cell className="font-mono text-xs">{provider.domains.join(", ")}</Cell>
                <Cell>
                  <NewAccountsOrg provider={provider} />
                </Cell>
                <Cell>
                  <StatusBadges provider={provider}>
                    <Badge tone={provider.hasClientSecret ? "neutral" : "danger"}>
                      {provider.hasClientSecret ? "Secret set" : "No secret"}
                    </Badge>
                    {provider.trustEmailClaim && (
                      <Badge tone="warning">Trusts unverified email</Badge>
                    )}
                  </StatusBadges>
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
            <Tab value="saml">SAML 2.0</Tab>
            <Tab value="scim">SCIM provisioning</Tab>
          </TabList>
          <Tabs.Panel value="oidc" keepMounted>
            <ProviderList />
          </Tabs.Panel>
          <Tabs.Panel value="saml" keepMounted>
            <SamlProviders />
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
