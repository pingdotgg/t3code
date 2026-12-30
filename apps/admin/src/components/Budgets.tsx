import type { CabriCodeAdminBudget } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeBudgetScopeType, CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useOrgFilter } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { text } from "../lib/formFields";
import { budgetsQuery, membersQuery, orgsQuery, teamsQuery } from "../lib/queries";
import { formatCount, formatTokens, formatUsd } from "../lib/usageFormat";
import { cn } from "../lib/utils";
import { ConfirmButton } from "./ConfirmButton";
import { FormDialog } from "./FormDialog";
import { OrgSelect } from "./OrgSelect";
import { QueryState } from "./QueryState";
import { Alert } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Checkbox, Field, Input, NameField } from "./ui/field";
import { Select, type SelectOption } from "./ui/select";

const SCOPES: ReadonlyArray<SelectOption<CabriCodeBudgetScopeType>> = [
  { value: "org", label: "The whole organization" },
  { value: "team", label: "A team" },
  { value: "user", label: "A person" },
];
const STATUS = {
  ok: { tone: "success", label: "On track" },
  warning: { tone: "warning", label: "Nearly used up" },
  exceeded: { tone: "danger", label: "Used up" },
} as const;

/** An empty field is no limit. */
const limit = (fields: FormData, name: string, unit: number) => {
  const typed = text(fields, name);
  return typed === "" ? null : Math.round(Number(typed) * unit);
};

const budgetFields = (fields: FormData) => ({
  name: text(fields, "name"),
  monthlyUsdLimitMicros: limit(fields, "usd", 1_000_000),
  monthlyTokenLimit: limit(fields, "tokens", 1),
  warnAtPercent: Number(text(fields, "warnAtPercent")),
  softWallEnabled: fields.has("softWallEnabled"),
  enabled: fields.has("enabled"),
});

interface BudgetParams {
  readonly orgId: CabriCodeOrgId;
  readonly budgetId: string;
}

export const createBudget = (orgId: CabriCodeOrgId, fields: FormData) =>
  callAdmin((client) =>
    client.budgetsAdmin.create({
      params: { orgId },
      payload: {
        ...budgetFields(fields),
        scopeType: text(fields, "scopeType") as CabriCodeBudgetScopeType,
        scopeId: text(fields, "scopeId") || null,
      },
    }),
  );

export const updateBudget = (params: BudgetParams, fields: FormData) =>
  callAdmin((client) => client.budgetsAdmin.update({ params, payload: budgetFields(fields) }));

export const deleteBudget = (params: BudgetParams) =>
  callAdmin((client) => client.budgetsAdmin.delete({ params }));

function ScopeFields({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const [scopeType, setScopeType] = useState<CabriCodeBudgetScopeType>("org");
  const teams = useQuery({ ...teamsQuery(orgId), enabled: scopeType === "team" });
  const members = useQuery({ ...membersQuery(orgId), enabled: scopeType === "user" });
  const options =
    scopeType === "team"
      ? teams.data?.map(({ id, name }) => ({ value: id, label: name }))
      : members.data?.map(({ userId, email }) => ({ value: userId, label: email }));
  const failed = scopeType === "team" ? teams.isError : members.isError;
  return (
    <>
      <Select
        label="Applies to"
        name="scopeType"
        options={SCOPES}
        value={scopeType}
        onChange={setScopeType}
      />
      {scopeType !== "org" && (
        <Select
          key={scopeType}
          label={scopeType === "team" ? "Team" : "Person"}
          name="scopeId"
          placeholder={
            failed ? "Could not load the list" : options?.length === 0 ? "There is none" : "Choose…"
          }
          options={options ?? []}
          disabled={!options?.length}
        />
      )}
    </>
  );
}

function BudgetFields({ budget }: { readonly budget?: CabriCodeAdminBudget }) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="US dollars per month">
          <Input
            name="usd"
            type="number"
            min={0.01}
            step={0.01}
            defaultValue={budget?.monthlyUsdLimitMicros ? budget.monthlyUsdLimitMicros / 1e6 : ""}
            placeholder="No limit"
          />
        </Field>
        <Field label="Tokens per month">
          <Input
            name="tokens"
            type="number"
            min={1}
            step={1}
            defaultValue={budget?.monthlyTokenLimit ?? ""}
            placeholder="No limit"
          />
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        Set one or both. The one that is closer counts. Months are in UTC.
      </p>
      <Field label="Warn at percent">
        <Input
          name="warnAtPercent"
          type="number"
          min={1}
          max={99}
          step={1}
          required
          defaultValue={budget?.warnAtPercent ?? 80}
        />
      </Field>
      <Checkbox
        name="softWallEnabled"
        defaultChecked={budget?.softWallEnabled ?? true}
        label="Soft wall: show the people it covers a banner in the app. Nothing is blocked."
      />
      <Checkbox
        name="enabled"
        defaultChecked={budget?.enabled ?? true}
        label="Enabled: alert when it is nearly used up, and when it is used up"
      />
    </>
  );
}

function Progress({
  label,
  used,
  max,
  warnAtPercent,
  format,
}: {
  readonly label: string;
  readonly used: number;
  readonly max: number;
  readonly warnAtPercent: number;
  readonly format: (value: number) => string;
}) {
  const percent = Math.floor((used / max) * 100);
  const amount = `${format(used)} of ${format(max)}`;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-xs tabular-nums">
        <span>{amount}</span>
        <span className="text-muted-foreground">{formatCount(percent)}%</span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={Math.min(percent, 100)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${amount}, ${percent}%`}
        className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
      >
        <div
          className={cn(
            "h-full rounded-full",
            percent >= 100
              ? "bg-destructive"
              : percent >= warnAtPercent
                ? "bg-warning"
                : "bg-muted-foreground",
          )}
          style={{ width: `${Math.min(percent, 100)}%` }}
        />
      </div>
    </div>
  );
}

const scopeName = ({ scopeType, scopeLabel }: CabriCodeAdminBudget) =>
  scopeType === "org" ? "Org" : `${scopeType === "team" ? "Team" : "User"}: ${scopeLabel}`;

const lastAlert = ({ lastExceededMonth, lastWarnMonth }: CabriCodeAdminBudget) =>
  // Both are written `YYYY-MM`, and in one month it is used up after it is nearly so.
  lastExceededMonth !== null && lastExceededMonth >= (lastWarnMonth ?? "")
    ? `Last alert: used up, ${lastExceededMonth}`
    : lastWarnMonth !== null
      ? `Last alert: nearly used up, ${lastWarnMonth}`
      : "No alert yet";

function Budget({
  budget,
  readOnly,
}: {
  readonly budget: CabriCodeAdminBudget;
  readonly readOnly: boolean;
}) {
  const { name, monthlyUsdLimitMicros, monthlyTokenLimit, warnAtPercent } = budget;
  const params = { orgId: budget.orgId, budgetId: budget.id };
  const status = STATUS[budget.status];
  return (
    <li className="flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 shadow-xs/5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col items-start gap-1.5">
          <h3 className="font-medium wrap-anywhere">{name}</h3>
          <div className="flex flex-wrap gap-1.5">
            <Badge>{scopeName(budget)}</Badge>
            {budget.softWallEnabled && <Badge>Soft wall</Badge>}
          </div>
        </div>
        {budget.enabled ? (
          <Badge dot tone={status.tone}>
            {status.label}
          </Badge>
        ) : (
          <Badge dot>Off</Badge>
        )}
      </div>
      {monthlyUsdLimitMicros !== null && (
        <Progress
          label={`Estimated cost of ${name}`}
          used={budget.currentUsdMicros}
          max={monthlyUsdLimitMicros}
          warnAtPercent={warnAtPercent}
          format={formatUsd}
        />
      )}
      {monthlyTokenLimit !== null && (
        <Progress
          label={`Tokens of ${name}`}
          used={budget.currentTokens}
          max={monthlyTokenLimit}
          warnAtPercent={warnAtPercent}
          format={(tokens) => `${formatTokens(tokens)} tokens`}
        />
      )}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Warns at {warnAtPercent}% · {lastAlert(budget)}
        </p>
        <div className="flex gap-2">
          <FormDialog
            label="Edit"
            accessibleLabel={`Edit ${name}`}
            size="sm"
            disabled={readOnly}
            title={`Edit ${name}`}
            description={`${scopeName(budget)}. Each alert is sent once a month, also when you raise a limit after it.`}
            submitLabel="Save"
            successMessage="Budget updated"
            onSubmit={(fields) => updateBudget(params, fields)}
          >
            <NameField defaultValue={name} />
            <BudgetFields budget={budget} />
          </FormDialog>
          <ConfirmButton
            label="Delete"
            accessibleLabel={`Delete ${name}`}
            variant="danger"
            disabled={readOnly}
            title={`Delete ${name}?`}
            description="Its alerts and banner stop. The usage it counted stays."
            successMessage="Budget deleted"
            onConfirm={() => deleteBudget(params)}
          />
        </div>
      </div>
    </li>
  );
}

function OrgBudgets({
  orgId,
  readOnly,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly readOnly: boolean;
}) {
  const budgets = useQuery(budgetsQuery(orgId));
  return (
    <section aria-label="Budgets" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          {readOnly
            ? "Budgets are read-only while the organization is suspended."
            : "What the organization, a team or a person may spend in a month. A budget alerts and never blocks work."}{" "}
          Route its alerts to your own tools, such as Slack or PagerDuty, under{" "}
          <Link
            to="/integrations"
            className="rounded-sm font-medium text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Integrations → Webhooks
          </Link>
          .
        </p>
        <FormDialog
          label="Create budget"
          icon={<PlusIcon aria-hidden />}
          variant="primary"
          disabled={readOnly}
          title="Create budget"
          description="It counts the usage of the current month from the start."
          successMessage="Budget created"
          onSubmit={(fields) => createBudget(orgId, fields)}
        >
          <NameField />
          <ScopeFields orgId={orgId} />
          <BudgetFields />
        </FormDialog>
      </div>
      <QueryState query={budgets}>
        {(rows) =>
          rows.length === 0 ? (
            <p className="rounded-xl border border-dashed p-6 text-center text-muted-foreground">
              There is no budget yet.
            </p>
          ) : (
            <ul aria-label="Budgets" className="grid gap-3 lg:grid-cols-2">
              {rows.map((budget) => (
                <Budget key={budget.id} budget={budget} readOnly={readOnly} />
              ))}
            </ul>
          )
        }
      </QueryState>
    </section>
  );
}

export function Budgets() {
  const [chosen] = useOrgFilter();
  const orgs = useQuery(orgsQuery);
  return (
    <QueryState query={orgs}>
      {(rows) => {
        const org = chosen ? rows.find(({ id }) => id === chosen) : rows.length === 1 && rows[0];
        return org ? (
          <OrgBudgets key={org.id} orgId={org.id} readOnly={org.suspendedAt !== null} />
        ) : (
          <Alert role="note" className="flex flex-wrap items-center justify-between gap-3">
            <p>A budget belongs to one organization. Choose which.</p>
            <OrgSelect hideLabel />
          </Alert>
        );
      }}
    </QueryState>
  );
}
