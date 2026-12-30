import type { CabriCodeAdminIssueLabel } from "@t3tools/contracts/cabricodeAdmin";
import type { ReactNode } from "react";

import type { ScopeParams } from "../../lib/queries";
import { Field, Input } from "../ui/field";

export interface AutomationProps {
  readonly params: ScopeParams;
  readonly labels: ReadonlyArray<CabriCodeAdminIssueLabel>;
  readonly readOnly: boolean;
}

export function AutomationSection({
  title,
  description,
  actions,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">{title}</h3>
          <p className="max-w-prose text-muted-foreground">{description}</p>
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Offers the scope's labels, and takes one that it does not have yet. */
export function LabelField({
  name,
  label,
  labels,
  defaultValue,
  required = false,
}: {
  readonly name: string;
  readonly label: string;
  readonly labels: AutomationProps["labels"];
  readonly defaultValue: string | null | undefined;
  readonly required?: boolean;
}) {
  return (
    <Field label={label}>
      <Input
        name={name}
        list={`${name}-options`}
        defaultValue={defaultValue ?? ""}
        required={required}
        maxLength={100}
        pattern=".*\S.*"
        autoComplete="off"
      />
      <datalist id={`${name}-options`}>
        {labels.map((option) => (
          <option key={option.id} value={option.name} />
        ))}
      </datalist>
    </Field>
  );
}
