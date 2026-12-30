import type {
  CabriCodeAdminEnvironment,
  CabriCodeDispatchRule,
  CabriCodeDispatchTriggerType,
} from "@t3tools/contracts/cabricodeAdmin";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CABRICODE_DISPATCH_DEFAULT_PROMPT,
  CABRICODE_DISPATCH_PLACEHOLDERS,
} from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { callAdmin } from "../../lib/adminApi";
import { rawText, text } from "../../lib/formFields";
import { dispatchRulesQuery, environmentsQuery, type ScopeParams } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { QueryState } from "../QueryState";
import { Badge } from "../ui/badge";
import { Checkbox, Field, Input, NameField, Textarea } from "../ui/field";
import { Select, type SelectOption } from "../ui/select";
import { Cell, EmptyRow, Table } from "../ui/table";
import { type AutomationProps, AutomationSection, LabelField } from "./AutomationSection";

const COLUMNS = ["Rule", "Trigger", "Machine", "Agent", "Status", ""];
const TRIGGERS: ReadonlyArray<SelectOption<CabriCodeDispatchTriggerType>> = [
  { value: "manual", label: "Manual" },
  { value: "issue_created", label: "On issue created" },
  { value: "label_added", label: "On label added" },
];
const triggerLabel = (type: CabriCodeDispatchTriggerType) =>
  TRIGGERS.find(({ value }) => value === type)!.label;

const ruleInput = ({ scopeKey }: ScopeParams, fields: FormData) => {
  const triggerType = TRIGGERS.find(({ value }) => value === text(fields, "triggerType"))!.value;
  return {
    scopeKey,
    name: text(fields, "name"),
    triggerType,
    triggerLabel: triggerType === "label_added" ? text(fields, "triggerLabel") : null,
    targetEnvironmentId: EnvironmentId.make(text(fields, "targetEnvironmentId")),
    promptTemplate: rawText(fields, "promptTemplate"),
    defaultProvider: text(fields, "defaultProvider") || null,
    defaultModel: text(fields, "defaultModel") || null,
    enabled: fields.has("enabled"),
  };
};

export const createRule = (params: ScopeParams, fields: FormData) =>
  callAdmin((client) =>
    client.issueDispatchAdmin.createRule({
      params: { orgId: params.orgId },
      payload: ruleInput(params, fields),
    }),
  );
export const replaceRule = (params: ScopeParams, ruleId: string, fields: FormData) =>
  callAdmin((client) =>
    client.issueDispatchAdmin.replaceRule({
      params: { orgId: params.orgId, ruleId },
      payload: ruleInput(params, fields),
    }),
  );
export const deleteRule = ({ orgId }: ScopeParams, ruleId: string) =>
  callAdmin((client) => client.issueDispatchAdmin.deleteRule({ params: { orgId, ruleId } }));

/** One per machine: of several links to it, only the first gets work. */
const machineOptions = (
  machines: ReadonlyArray<CabriCodeAdminEnvironment>,
  rule: CabriCodeDispatchRule | undefined,
): ReadonlyArray<SelectOption<string>> => {
  const options = new Map<string, string>();
  for (const machine of machines.toSorted((a, b) => a.linkedAt.localeCompare(b.linkedAt))) {
    if (options.has(machine.environmentId)) continue;
    const owner = machine.ownershipMode === "org" ? "the organization" : machine.ownerEmail;
    options.set(machine.environmentId, `${machine.label} (${owner})`);
  }
  if (rule && !options.has(rule.targetEnvironmentId)) {
    options.set(rule.targetEnvironmentId, "A machine that is no longer linked");
  }
  return [...options].map(([value, label]) => ({ value, label }));
};

export function RuleFields({
  rule,
  labels,
  machines,
}: {
  readonly rule?: CabriCodeDispatchRule;
  readonly labels: AutomationProps["labels"];
  readonly machines: ReadonlyArray<CabriCodeAdminEnvironment>;
}) {
  const [trigger, setTrigger] = useState(rule?.triggerType ?? "manual");
  const options = machineOptions(machines, rule);
  return (
    <>
      <NameField defaultValue={rule?.name} maxLength={120} />
      <Select
        label="Trigger"
        name="triggerType"
        options={TRIGGERS}
        value={trigger}
        onChange={setTrigger}
      />
      {trigger === "label_added" && (
        <LabelField
          name="triggerLabel"
          label="Trigger label"
          labels={labels}
          defaultValue={rule?.triggerLabel}
          required
        />
      )}
      <div className="flex flex-col gap-1.5">
        <Select
          label="Target machine"
          name="targetEnvironmentId"
          options={options}
          defaultValue={rule?.targetEnvironmentId ?? options[0]?.value ?? ""}
        />
        <p className="text-xs text-muted-foreground">
          It only takes work when its server runs with{" "}
          <code className="break-all">CABRICODE_ACCEPT_ISSUE_DISPATCH=true</code>.
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Field label="Prompt template">
          <Textarea
            name="promptTemplate"
            className="font-mono"
            rows={7}
            defaultValue={rule?.promptTemplate ?? CABRICODE_DISPATCH_DEFAULT_PROMPT}
            required
            maxLength={8_192}
          />
        </Field>
        <p className="text-xs text-muted-foreground">Filled in from the issue:</p>
        <ul aria-label="Placeholders" className="flex flex-wrap gap-1">
          {CABRICODE_DISPATCH_PLACEHOLDERS.map((placeholder) => (
            <li key={placeholder} className="flex">
              <Badge mono>{placeholder}</Badge>
            </li>
          ))}
        </ul>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Provider (optional)">
          <Input
            name="defaultProvider"
            className="font-mono"
            defaultValue={rule?.defaultProvider ?? ""}
            maxLength={64}
            placeholder="codex"
            autoComplete="off"
          />
        </Field>
        <Field label="Model (optional)">
          <Input
            name="defaultModel"
            className="font-mono"
            defaultValue={rule?.defaultModel ?? ""}
            maxLength={128}
            autoComplete="off"
          />
        </Field>
      </div>
      <Checkbox
        name="enabled"
        defaultChecked={rule?.enabled ?? true}
        label="Enabled: the rule can start agents"
      />
    </>
  );
}

function RuleStatus({ rule }: { readonly rule: CabriCodeDispatchRule }) {
  if (!rule.enabled) return <Badge dot>Disabled</Badge>;
  return rule.targetEnvironmentLabel === null ? (
    <Badge tone="danger" dot>
      Machine unlinked
    </Badge>
  ) : (
    <Badge tone="success" dot>
      Enabled
    </Badge>
  );
}

export function DispatchRules({ params, labels, readOnly }: AutomationProps) {
  const rules = useQuery(dispatchRulesQuery(params));
  const machines = useQuery(environmentsQuery({ orgId: params.orgId }));
  const linked = machines.data ?? [];
  return (
    <AutomationSection
      title="Dispatch rules"
      description="A rule hands an issue to an agent on one of the organization's machines."
      actions={
        <FormDialog
          label="Create rule"
          icon={<PlusIcon aria-hidden />}
          disabled={readOnly || linked.length === 0}
          title="Create dispatch rule"
          description="The issue's text goes into the prompt, so mind who can file issues in this scope."
          successMessage="Rule created"
          onSubmit={(fields) => createRule(params, fields)}
        >
          <RuleFields labels={labels} machines={linked} />
        </FormDialog>
      }
    >
      <QueryState query={rules}>
        {(rows) => (
          <Table label="Dispatch rules" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>
                {machines.data?.length === 0
                  ? "Link a machine to this organization to make a rule for it."
                  : "No rules yet. Agents start only when people start them."}
              </EmptyRow>
            )}
            {rows.map((rule) => (
              <tr key={rule.id}>
                <Cell className="min-w-36 font-medium wrap-anywhere">{rule.name}</Cell>
                <Cell>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="whitespace-nowrap">{triggerLabel(rule.triggerType)}</span>
                    {rule.triggerLabel !== null && <Badge>{rule.triggerLabel}</Badge>}
                  </div>
                </Cell>
                <Cell className="wrap-anywhere">
                  {rule.targetEnvironmentLabel ?? (
                    <span className="font-mono text-xs text-muted-foreground">
                      {rule.targetEnvironmentId}
                    </span>
                  )}
                </Cell>
                <Cell className="font-mono text-xs">
                  {[rule.defaultProvider, rule.defaultModel].filter(Boolean).join(" / ") ||
                    "Project default"}
                </Cell>
                <Cell>
                  <RuleStatus rule={rule} />
                </Cell>
                <Cell>
                  <div className="flex justify-end gap-2">
                    <FormDialog
                      label="Edit"
                      accessibleLabel={`Edit rule ${rule.name}`}
                      size="sm"
                      disabled={readOnly || machines.data === undefined}
                      title={`Edit ${rule.name}`}
                      description="The rule then acts with your access to the machine. Work already queued does not change."
                      submitLabel="Save"
                      successMessage="Rule updated"
                      onSubmit={(fields) => replaceRule(params, rule.id, fields)}
                    >
                      <RuleFields rule={rule} labels={labels} machines={linked} />
                    </FormDialog>
                    <ConfirmButton
                      label="Delete"
                      accessibleLabel={`Delete rule ${rule.name}`}
                      variant="danger"
                      disabled={readOnly}
                      title={`Delete ${rule.name}?`}
                      description="Work it already queued still runs, and webhooks that use it only file issues from then on."
                      successMessage="Rule deleted"
                      onConfirm={() => deleteRule(params, rule.id)}
                    />
                  </div>
                </Cell>
              </tr>
            ))}
          </Table>
        )}
      </QueryState>
    </AutomationSection>
  );
}
