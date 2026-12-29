import type { CabriCodeOrgPolicyState } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import type {
  ManagedPolicyClient,
  ManagedPolicyDocument,
  ManagedUpdatesMode,
} from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useMutation } from "@tanstack/react-query";
import * as Result from "effect/Result";
import { type ReactNode, useState } from "react";

import { callAdmin } from "../../lib/adminApi";
import { draftOf, type PolicyCapability, type PolicyDraft, readDraft } from "../../lib/policyDraft";
import { ConfirmButton } from "../ConfirmButton";
import { ErrorNotice } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox, Field, Input, Textarea } from "../ui/field";
import { Select, type SelectOption } from "../ui/select";
import { toast } from "../ui/toast";
import { ProviderRules } from "./ProviderRules";

const RUNTIME_MODES: ReadonlyArray<SelectOption<RuntimeMode | null>> = [
  { value: null, label: "Unrestricted" },
  { value: "approval-required", label: "Supervised" },
  { value: "auto-accept-edits", label: "Auto-accept edits" },
  { value: "auto", label: "Auto" },
  { value: "full-access", label: "Full access" },
];
const CLIENTS: ReadonlyArray<SelectOption<ManagedPolicyClient>> = [
  { value: "desktop", label: "Desktop" },
  { value: "local-browser", label: "Local browser" },
  { value: "remote", label: "Remote" },
];
const CAPABILITIES: ReadonlyArray<SelectOption<PolicyCapability>> = [
  { value: "connect", label: "CabriCode Cloud" },
  { value: "webhookTasks", label: "Webhook tasks" },
  { value: "telemetry", label: "Product telemetry" },
  { value: "browserCookieImport", label: "Browser cookie import" },
  { value: "previewTunnel", label: "Preview tunnel" },
  { value: "worktreeLayoutCommands", label: "Worktree layout commands" },
  { value: "linkedEnvironments", label: "Linked environments" },
  { value: "mcpGateway", label: "MCP gateway" },
];
const UPDATE_MODES: ReadonlyArray<SelectOption<ManagedUpdatesMode>> = [
  { value: "auto", label: "Check for updates" },
  { value: "off", label: "Off: updates come through MDM" },
];
const SETTINGS_EXAMPLE = `{
  "enableAgentBrowserAccess": { "value": false, "locked": true }
}`;

export const putPolicy = (orgId: CabriCodeOrgId, document: ManagedPolicyDocument) =>
  callAdmin((client) => client.orgPolicy.put({ params: { orgId }, payload: { document } }));
export const deletePolicy = (orgId: CabriCodeOrgId) =>
  callAdmin((client) => client.orgPolicy.delete({ params: { orgId } }));

function Section({
  title,
  hint,
  children,
}: {
  readonly title: string;
  readonly hint: string;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="grid gap-3 p-4 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-8"
    >
      <div className="flex flex-col gap-1">
        <h2 className="font-medium">{title}</h2>
        <p className="max-w-prose text-xs text-muted-foreground">{hint}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  );
}

/** One checkbox for each option, in the order of `options` whatever is ticked first. */
function CheckboxGrid<Value extends string>({
  options,
  checked,
  onChange,
}: {
  readonly options: ReadonlyArray<SelectOption<Value>>;
  readonly checked: ReadonlyArray<Value>;
  readonly onChange: (checked: ReadonlyArray<Value>) => void;
}) {
  return (
    <div className="grid gap-2.5 sm:grid-cols-2">
      {options.map(({ value, label }) => (
        <Checkbox
          key={value}
          label={label}
          checked={checked.includes(value)}
          onChange={(event) =>
            onChange(
              options
                .map((option) => option.value)
                .filter((other) =>
                  other === value ? event.target.checked : checked.includes(other),
                ),
            )
          }
        />
      ))}
    </div>
  );
}

export function PolicyEditor({
  org,
  policy,
  readOnly,
}: {
  readonly org: { readonly id: CabriCodeOrgId; readonly name: string };
  readonly policy: CabriCodeOrgPolicyState["policy"];
  readonly readOnly: boolean;
}) {
  /** Null until something is edited, so an untouched form follows the server. */
  const [edited, setEdited] = useState<{
    readonly draft: PolicyDraft;
    /** When the policy it began from was published. */
    readonly base: string | undefined;
  } | null>(null);
  /** The form says what is wrong once someone tried to publish it. */
  const [refused, setRefused] = useState(false);
  const save = useMutation({
    mutationFn: (document: ManagedPolicyDocument) => putPolicy(org.id, document),
    onSuccess: () => toast.success("Policy published"),
  });
  const draft = edited?.draft ?? draftOf(policy?.document, org.name);
  const locked = readOnly || save.isPending;
  const outdated = !save.isPending && edited !== null && edited.base !== policy?.updatedAt;
  const result = readDraft(draft);
  const change = (fields: Partial<PolicyDraft>) =>
    setEdited({
      draft: { ...draft, ...fields },
      base: edited ? edited.base : policy?.updatedAt,
    });
  const reset = () => {
    setEdited(null);
    setRefused(false);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-card px-4 py-3 shadow-xs/5">
        {policy ? (
          <>
            <Badge tone="success" dot>
              Published
            </Badge>
            <span>Version {policy.version}</span>
            <span className="text-muted-foreground">
              Fingerprint{" "}
              <code className="font-mono text-xs text-foreground">{policy.fingerprint}</code>
            </span>
            <span className="text-muted-foreground">
              Updated <Timestamp value={policy.updatedAt} />
            </span>
          </>
        ) : (
          <>
            <Badge dot>Not published</Badge>
            <span className="text-muted-foreground">
              This draft applies to no machine until you publish it.
            </span>
          </>
        )}
        {policy && !readOnly && (
          <div className="ml-auto">
            <ConfirmButton
              label="Remove policy"
              accessibleLabel="Remove policy"
              variant="danger"
              title="Remove this policy?"
              description="Its address stops answering. Machines that point at it go on with the last policy they saved, and one without a saved copy does not start. To lift the rules everywhere, publish a policy without any, or take the bootstrap file off the machines."
              successMessage="Policy removed"
              disabled={locked || edited !== null}
              onConfirm={() => deletePolicy(org.id)}
            />
          </div>
        )}
      </div>
      <p className="max-w-prose text-xs text-muted-foreground">
        Machines read the policy when CabriCode starts. Run{" "}
        <code className="font-mono">cabricode policy show</code> on one to compare its fingerprint.
        Anyone who knows the policy URL can read the policy, so keep passwords and tokens out of it.
      </p>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          setRefused(Result.isFailure(result));
          if (Result.isSuccess(result)) save.mutate(result.success, { onSuccess: reset });
        }}
      >
        <fieldset
          disabled={locked}
          className="min-w-0 divide-y rounded-xl border bg-card shadow-xs/5"
        >
          <Section
            title="Organization"
            hint="People see “Managed by” this name beside whatever the policy locks."
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Display name">
                <Input
                  value={draft.organization}
                  onChange={(event) => change({ organization: event.target.value })}
                  required
                  pattern=".*\S.*"
                  autoComplete="off"
                />
              </Field>
              <Field label="Support URL (optional)">
                <Input
                  type="url"
                  value={draft.supportUrl}
                  onChange={(event) => change({ supportUrl: event.target.value })}
                  placeholder="https://it.example.com"
                  autoComplete="off"
                />
              </Field>
            </div>
          </Section>
          <Section
            title="Permission mode"
            hint="The broadest mode a thread may run in. With a limit, people cannot change how a provider starts either, so pin what your providers need."
          >
            <Select
              label="Broadest runtime mode"
              className="max-w-sm"
              options={RUNTIME_MODES}
              value={draft.maxRuntimeMode}
              onChange={(maxRuntimeMode) => change({ maxRuntimeMode })}
              disabled={locked}
            />
          </Section>
          <Section
            title="Clients"
            hint="Which apps may connect to a machine. Without Remote, no other device can. Keep Desktop for machines that use the desktop app."
          >
            <CheckboxGrid
              options={CLIENTS}
              checked={draft.clients}
              onChange={(clients) => change({ clients })}
            />
          </Section>
          <Section
            title="Capabilities"
            hint="What is unticked is off for everyone on the machine. A ticked one is allowed, not forced on."
          >
            <CheckboxGrid
              options={CAPABILITIES}
              checked={CAPABILITIES.map(({ value }) => value).filter(
                (value) => !draft.blocked.includes(value),
              )}
              onChange={(allowed) =>
                change({
                  blocked: CAPABILITIES.map(({ value }) => value).filter(
                    (value) => !allowed.includes(value),
                  ),
                })
              }
            />
          </Section>
          <Section
            title="Providers"
            hint="Which agents may run, and how they start. Pinned values apply to every instance of a provider. ACP Registry lets people add agents of their own choice."
          >
            <ProviderRules draft={draft} onChange={change} />
          </Section>
          <Section title="Updates" hint="How CabriCode updates itself on these machines.">
            <div className="grid gap-4 sm:grid-cols-2">
              <Select
                label="Mode"
                options={UPDATE_MODES}
                value={draft.updatesMode}
                onChange={(updatesMode) => change({ updatesMode })}
                disabled={locked}
              />
              <Field label="Update feed URL (optional)">
                <Input
                  type="url"
                  value={draft.feedUrl}
                  onChange={(event) => change({ feedUrl: event.target.value })}
                  placeholder="https://updates.example.com/cabricode/"
                  pattern="[Hh][Tt][Tt][Pp][Ss]://.*"
                  title="An https address"
                  autoComplete="off"
                />
              </Field>
            </div>
            <Checkbox
              label="Allow nightly releases"
              checked={draft.allowNightly}
              onChange={(event) => change({ allowNightly: event.target.checked })}
            />
          </Section>
          <Section
            title="Advanced"
            hint="Settings by their path in settings.json. “locked”: true enforces a value, and false only sets the default. “cabricode policy settings” lists the paths."
          >
            <Field label="Managed settings (JSON, optional)">
              <Textarea
                value={draft.settings}
                onChange={(event) => change({ settings: event.target.value })}
                placeholder={SETTINGS_EXAMPLE}
                rows={5}
                className="font-mono text-xs"
                spellCheck={false}
              />
            </Field>
            <details className="group">
              <summary className="w-fit cursor-pointer rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
                Policy as JSON
              </summary>
              <pre
                // Scrolls, so a keyboard has to reach it.
                tabIndex={0}
                aria-label="Policy as JSON"
                className="mt-2 max-h-96 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {Result.match(result, {
                  onSuccess: (document) => JSON.stringify(document, null, 2),
                  onFailure: (problem) => problem,
                })}
              </pre>
            </details>
          </Section>
        </fieldset>
        {outdated ? (
          <Alert role="alert" tone="warning">
            This policy was published again while you were editing, here or by someone else. Discard
            your changes to start from what is published.
          </Alert>
        ) : refused && Result.isFailure(result) ? (
          <Alert role="alert" tone="error" className="whitespace-pre-wrap">
            {result.failure}
          </Alert>
        ) : (
          save.isError && <ErrorNotice error={save.error} />
        )}
        {!readOnly && (
          <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center justify-end gap-2 border-t bg-background px-1 py-3">
            {edited !== null && (
              <span className="mr-auto text-muted-foreground">You have unpublished changes.</span>
            )}
            <Button
              disabled={locked || edited === null}
              onClick={() => {
                reset();
                save.reset();
              }}
            >
              Discard changes
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={locked || outdated || (edited === null && policy !== null)}
            >
              Save &amp; publish
            </Button>
          </div>
        )}
      </form>
    </div>
  );
}
