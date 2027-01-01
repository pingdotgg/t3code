import type {
  CabriCodeAdminOrg,
  CabriCodeOrgSettings,
  CabriCodeOrgSettingsUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type ChangeEvent, type ReactNode, useId, useState } from "react";

import { callAdmin } from "../lib/adminApi";
import { orgSettingsQuery } from "../lib/queries";
import { ErrorNotice, QueryState } from "./QueryState";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Checkbox, Field, Input } from "./ui/field";
import { Select } from "./ui/select";
import { toast } from "./ui/toast";

type Org = Pick<CabriCodeAdminOrg, "id" | "suspendedAt">;

const LINK_LIFETIMES = [
  { value: null, label: "No limit" },
  { value: "1", label: "1 day" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
] as const;

const GUEST_PERMISSIONS = [
  { value: "prompt", label: "Read and send messages" },
  { value: "read", label: "Read only" },
] as const;

/** Settings that are a number, or nothing for no maximum. */
type LimitName =
  | "defaultGrantMaxHours"
  | "sessionMaxAgeDays"
  | "maxGuestLinksPerEnv"
  | "maxGuestLinkHours";

export const updateOrgSettings = (
  orgId: CabriCodeOrgId,
  payload: CabriCodeOrgSettingsUpdateInput,
) => callAdmin((client) => client.organizations.updateSettings({ params: { orgId }, payload }));

function Setting({
  hint,
  indent = false,
  children,
}: {
  readonly hint: string;
  readonly indent?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5 p-4">
      {children}
      <p className={`max-w-prose text-xs text-muted-foreground ${indent ? "pl-6" : ""}`}>{hint}</p>
    </div>
  );
}

function SettingsForm({
  org,
  settings,
}: {
  readonly org: Org;
  readonly settings: CabriCodeOrgSettings;
}) {
  // Only what was touched is sent, so nobody undoes what someone else changed meanwhile.
  const [draft, setDraft] = useState<CabriCodeOrgSettingsUpdateInput>({});
  const [limits, setLimits] = useState<Partial<Record<LimitName, string>>>({});
  const save = useMutation({
    mutationFn: (input: CabriCodeOrgSettingsUpdateInput) => updateOrgSettings(org.id, input),
    onSuccess: () => toast.success("Organization settings saved"),
  });
  const change = (input: CabriCodeOrgSettingsUpdateInput) =>
    setDraft((current) => ({ ...current, ...input }));
  const guestHeading = useId();
  const shown = { ...settings, ...draft };
  const suspended = org.suspendedAt !== null;
  const disabled = suspended || save.isPending;
  const limit = (name: LimitName, max: number) =>
    ({
      type: "number",
      inputMode: "numeric",
      min: 1,
      max,
      step: 1,
      placeholder: "No maximum",
      autoComplete: "off",
      value: limits[name] ?? settings[name] ?? "",
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        const { value } = event.target;
        setLimits((current) => ({ ...current, [name]: value }));
      },
    }) as const;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(
          {
            ...draft,
            ...Object.fromEntries(
              Object.entries(limits).map(([name, text]) => [
                name,
                text === "" ? null : Number(text),
              ]),
            ),
          },
          {
            onSuccess: () => {
              setDraft({});
              setLimits({});
            },
          },
        );
      }}
    >
      {suspended && (
        <Alert role="note" tone="warning">
          These settings are read-only while the organization is suspended.
        </Alert>
      )}
      <div className="divide-y rounded-xl border bg-card shadow-xs/5">
        <Setting
          indent
          hint="A public link opens a shared conversation to anyone who has it. Turning this off also closes the links that exist, until you turn it on again."
        >
          <Checkbox
            label="Allow public share links"
            checked={shown.allowPublicShareLinks}
            onChange={(event) => change({ allowPublicShareLinks: event.target.checked })}
            disabled={disabled}
          />
        </Setting>
        <Setting hint="Applies to new links. Links that exist keep their expiry.">
          <Select
            label="Max public share link lifetime"
            className="max-w-sm"
            options={LINK_LIFETIMES}
            value={
              LINK_LIFETIMES.find(({ value }) => value === String(shown.maxShareLinkDays))?.value ??
              null
            }
            onChange={(days) =>
              change({ maxShareLinkDays: days === null ? null : (Number(days) as 1 | 7 | 30) })
            }
            disabled={disabled || !shown.allowPublicShareLinks}
          />
        </Setting>
        <Setting hint="With a maximum, every new grant has to expire within it. Leave it empty to allow grants that never expire. Grants that exist are not changed.">
          <Field label="Maximum environment grant duration (hours)" className="max-w-sm">
            <Input {...limit("defaultGrantMaxHours", 8760)} disabled={disabled} />
          </Field>
        </Setting>
        <Setting
          indent
          hint="People run agents only on machines they own, such as a sandbox they launched. New Operate and Admin grants are refused on every machine, sandboxes included, and those that exist stop working until you turn this off again. Turning it on disconnects everyone who was given access to those machines; people with Connect, which is read-only, can come straight back."
        >
          <Checkbox
            label="Enforce sandbox-only sharing"
            checked={shown.enforceSandboxOnlySharing}
            onChange={(event) => change({ enforceSandboxOnlySharing: event.target.checked })}
            disabled={disabled}
          />
        </Setting>
        <Setting
          indent
          hint="Turning this off also stops the keys they already have from reaching this organization. Owners, admins and superadmins keep theirs."
        >
          <Checkbox
            label="Allow personal API keys for members/viewers"
            checked={shown.allowMemberApiKeys}
            onChange={(event) => change({ allowMemberApiKeys: event.target.checked })}
            disabled={disabled}
          />
        </Setting>
        <Setting
          indent
          hint="People who sign in with a password cannot use this organization until they set up an authenticator app in their account settings. That includes you. Single sign-on users are not affected: their provider decides. Superadmins can always open this dashboard."
        >
          <Checkbox
            label="Require 2FA for password users"
            checked={shown.requireMfaForPasswordUsers}
            onChange={(event) => change({ requireMfaForPasswordUsers: event.target.checked })}
            disabled={disabled}
          />
        </Setting>
        <Setting hint="Counted from the sign-in, however active someone is. After that, this organization asks them to sign in again; other organizations are not affected. Leave it empty for no limit. API keys do not expire with it.">
          <Field label="Max session lifetime (days, 1–90)" className="max-w-sm">
            <Input {...limit("sessionMaxAgeDays", 90)} disabled={disabled} />
          </Field>
        </Setting>
        <Setting
          indent
          hint="Linked machines report how many turns and tokens each person used of each model per day, and about what it cost, for the last 7 days and from then on. Only agents that a machine shows in its own Usage are counted. The reports hold no prompts, source code, file paths or thread titles. Turning this off stops new reports and keeps what was reported."
        >
          <Checkbox
            label="Enable privacy-preserving usage analytics"
            checked={shown.usageReportingEnabled}
            onChange={(event) => change({ usageReportingEnabled: event.target.checked })}
            disabled={disabled}
          />
        </Setting>
      </div>
      <section aria-labelledby={guestHeading} className="flex flex-col gap-3 pt-3">
        <div className="flex flex-col gap-1">
          <h2 id={guestHeading} className="text-base font-semibold">
            Guest sharing
          </h2>
          <p className="max-w-prose text-xs text-muted-foreground">
            A guest link lets someone without an account follow one conversation on a machine. The
            linked machines of this organization enforce these limits.
          </p>
        </div>
        <div className="divide-y rounded-xl border bg-card shadow-xs/5">
          <Setting
            indent
            hint="Turning this off refuses new links and new guest messages. Links that are open can still be read until they expire, within 24 hours."
          >
            <Checkbox
              label="Allow guest links"
              checked={shown.allowGuestLinks}
              onChange={(event) => change({ allowGuestLinks: event.target.checked })}
              disabled={disabled}
            />
          </Setting>
          <Setting hint="Read only also stops guests from writing in the conversations that are already shared.">
            <Select
              label="What guests may do"
              className="max-w-sm"
              options={GUEST_PERMISSIONS}
              value={draft.maxGuestPermission ?? settings.maxGuestPermission}
              onChange={(maxGuestPermission) => change({ maxGuestPermission })}
              disabled={disabled || !shown.allowGuestLinks}
            />
          </Setting>
          <Setting hint="From 1 to 100. Leave it empty for no maximum. Links that exist are not closed.">
            <Field label="Maximum open guest links per machine" className="max-w-sm">
              <Input
                {...limit("maxGuestLinksPerEnv", 100)}
                disabled={disabled || !shown.allowGuestLinks}
              />
            </Field>
          </Setting>
          <Setting hint="From 1 to 720. A machine never keeps a link open for more than 24 hours, so a higher number changes nothing today.">
            <Field label="Maximum guest link lifetime (hours)" className="max-w-sm">
              <Input
                {...limit("maxGuestLinkHours", 720)}
                disabled={disabled || !shown.allowGuestLinks}
              />
            </Field>
          </Setting>
        </div>
      </section>
      {save.isError && <ErrorNotice error={save.error} />}
      {!suspended && (
        <div className="flex justify-end">
          <Button
            type="submit"
            variant="primary"
            disabled={save.isPending || Object.keys({ ...draft, ...limits }).length === 0}
          >
            Save settings
          </Button>
        </div>
      )}
    </form>
  );
}

export function OrgSettingsPanel({ org }: { readonly org: Org }) {
  const settings = useQuery(orgSettingsQuery(org.id));
  return (
    <QueryState query={settings}>
      {(current) => <SettingsForm org={org} settings={current} />}
    </QueryState>
  );
}
