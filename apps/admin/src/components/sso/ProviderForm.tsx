/** What the forms and tables of OpenID Connect and SAML providers have in common. */
import type { CabriCodeSsoMappedRole } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { ORG_ROLES } from "../../lib/access";
import { list, text } from "../../lib/formFields";
import { orgsQuery, signInProvidersQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { ErrorNotice } from "../QueryState";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox, Field, Input, NameField } from "../ui/field";
import { Select } from "../ui/select";
import { toast } from "../ui/toast";
import { groupMappingsOf } from "./GroupMappings";

/** The part of either provider that both have. */
interface CommonProvider {
  readonly providerId: string;
  readonly displayName: string;
  readonly domains: ReadonlyArray<string>;
  readonly autoProvisionOrgId: string | null;
  readonly defaultRole: CabriCodeSsoMappedRole;
  readonly enabled: boolean;
  readonly enforceSso: boolean;
}
interface Editing {
  /** Absent while creating one. */
  readonly provider: CommonProvider | undefined;
}

const isDefaultRole = (role: string): role is CabriCodeSsoMappedRole =>
  role === "admin" || role === "member" || role === "viewer";

export const commonSettings = (fields: FormData) => {
  const orgId = text(fields, "autoProvisionOrgId");
  const role = text(fields, "defaultRole");
  return {
    displayName: text(fields, "displayName"),
    domains: list(fields, "domains").map((domain) => domain.toLowerCase()),
    autoProvisionOrgId: orgId === "" ? null : CabriCodeOrgId.make(orgId),
    defaultRole: isDefaultRole(role) ? role : ("member" as const),
    enabled: fields.has("enabled"),
    enforceSso: fields.has("enforceSso"),
    groupMappings: groupMappingsOf(fields),
  };
};

/** Where the provider sends people back to: only the cloud's public address. */
export const useAuthOrigin = () =>
  useQuery(signInProvidersQuery).data?.authOrigin ?? window.location.origin;

/** Stands in the addresses below for the id that nobody typed yet. */
export const NO_ID = "PROVIDER-ID";

/** The patterns say what the contract accepts, so that the browser can point at the field. */
export function IdentityFields({
  provider,
  maxIdLength,
  placeholder,
  onIdChange,
}: Editing & {
  readonly maxIdLength: number;
  readonly placeholder: string;
  readonly onIdChange: (providerId: string) => void;
}) {
  return (
    <>
      <NameField label="Display name" name="displayName" defaultValue={provider?.displayName} />
      <Field label={provider ? "Provider ID (cannot change)" : "Provider ID (permanent)"}>
        <Input
          name="providerId"
          className="font-mono"
          defaultValue={provider?.providerId}
          disabled={provider !== undefined}
          onChange={(event) => onIdChange(event.target.value.trim())}
          required
          minLength={2}
          maxLength={maxIdLength}
          pattern="(?!credential$)[a-z0-9][a-z0-9\-]*"
          title="Lowercase letters, digits and dashes. “credential” is reserved."
          placeholder={placeholder}
          autoComplete="off"
        />
      </Field>
    </>
  );
}

export function DomainsField({ provider }: Editing) {
  return (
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
  );
}

export function NewAccountFields({
  provider,
  roles,
}: Editing & { readonly roles: ReadonlyArray<CabriCodeSsoMappedRole> }) {
  const orgs = useQuery(orgsQuery);
  return (
    <>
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
          options={ORG_ROLES.filter(({ value }) => roles.some((role) => role === value))}
        />
      </div>
      {orgs.isError && <ErrorNotice error={orgs.error} />}
    </>
  );
}

export function AvailabilityFields({ provider }: Editing) {
  return (
    <>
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
          up with a password, here or in the apps. Superadmins keep password access, to get back in
          when the provider fails.
        </p>
      </div>
    </>
  );
}

/** The cells before and after an address, and the badges both kinds show. */
export function ProviderName({ provider }: { readonly provider: CommonProvider }) {
  return (
    <>
      <div className="font-medium">{provider.displayName}</div>
      <div className="font-mono text-xs text-muted-foreground">{provider.providerId}</div>
    </>
  );
}

export function NewAccountsOrg({ provider }: { readonly provider: CommonProvider }) {
  const orgs = useQuery(orgsQuery);
  const { autoProvisionOrgId, defaultRole } = provider;
  if (autoProvisionOrgId === null) {
    return <span className="text-muted-foreground">No organization</span>;
  }
  return (
    <>
      <div>
        {orgs.data?.find(({ id }) => id === autoProvisionOrgId)?.name ?? autoProvisionOrgId}
      </div>
      <div className="text-xs text-muted-foreground">as {defaultRole}</div>
    </>
  );
}

export function StatusBadges({
  provider,
  children,
}: {
  readonly provider: CommonProvider & { readonly groupMappings: ReadonlyArray<unknown> };
  readonly children?: ReactNode;
}) {
  const { enabled, enforceSso, groupMappings } = provider;
  return (
    <div className="flex flex-wrap gap-1">
      <Badge tone={enabled ? "success" : "neutral"}>{enabled ? "Enabled" : "Disabled"}</Badge>
      {enforceSso && <Badge tone={enabled ? "warning" : "neutral"}>SSO enforced</Badge>}
      {groupMappings.length > 0 && (
        <Badge>
          {groupMappings.length} group mapping
          {groupMappings.length > 1 && "s"}
        </Badge>
      )}
      {children}
    </div>
  );
}

export function RowActions({
  provider,
  setEnabled,
  onDelete,
  deletedMessage,
  children,
}: {
  readonly provider: CommonProvider;
  readonly setEnabled: (enabled: boolean) => Promise<unknown>;
  readonly onDelete: () => Promise<unknown>;
  readonly deletedMessage: string;
  /** The button that edits it. */
  readonly children: ReactNode;
}) {
  const { displayName, enabled } = provider;
  const toggle = useMutation({
    mutationFn: () => setEnabled(!enabled),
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
        {children}
        <ConfirmButton
          label="Delete"
          accessibleLabel={`Delete ${displayName}`}
          variant="danger"
          title={`Delete ${displayName}?`}
          description="Every account linked through it loses that link. Someone without a password can no longer sign in until you reset theirs. To pause it instead, disable it."
          successMessage={deletedMessage}
          onConfirm={onDelete}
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
