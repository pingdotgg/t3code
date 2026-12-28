import type { CabriCodeAdminIssueLabel } from "@t3tools/contracts/cabricodeAdmin";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { callAdmin } from "../../lib/adminApi";
import { text } from "../../lib/formFields";
import type { ScopeParams } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { Badge } from "../ui/badge";
import { Checkbox, NameField } from "../ui/field";
import { Cell, EmptyRow, Table } from "../ui/table";

const COLUMNS = ["Label", "Issues", ""];

/** Stored colors may lack the `#` that CSS and the color picker need. */
const cssColor = (color: string) => (color.startsWith("#") ? color : `#${color}`);

const labelInput = (fields: FormData) => ({
  name: text(fields, "name"),
  // A disabled picker is not in the form at all.
  color: text(fields, "color") || null,
});

export const createLabel = (params: ScopeParams, fields: FormData) =>
  callAdmin((client) => client.issueConfig.createLabel({ params, payload: labelInput(fields) }));

export const updateLabel = (params: ScopeParams, labelId: string, fields: FormData) =>
  callAdmin((client) =>
    client.issueConfig.updateLabel({
      params: { ...params, labelId },
      payload: labelInput(fields),
    }),
  );

export const deleteLabel = (params: ScopeParams, labelId: string) =>
  callAdmin((client) => client.issueConfig.deleteLabel({ params: { ...params, labelId } }));

export function LabelSwatch({ color }: { readonly color: string | null }) {
  return (
    <span
      aria-hidden
      className="size-3 shrink-0 rounded-full border border-foreground/25"
      style={color === null ? undefined : { backgroundColor: cssColor(color) }}
    />
  );
}

function LabelFields({ label }: { readonly label?: CabriCodeAdminIssueLabel }) {
  const color = label?.color ?? null;
  const [hasColor, setHasColor] = useState(label === undefined || color !== null);
  return (
    <>
      <NameField defaultValue={label?.name} />
      <div className="flex h-9 items-center gap-3 sm:h-8">
        <Checkbox
          label="Color"
          checked={hasColor}
          onChange={(event) => setHasColor(event.target.checked)}
        />
        {hasColor && (
          <input
            type="color"
            name="color"
            aria-label="Pick a color"
            defaultValue={cssColor(color ?? "#6b7280")}
            className="h-8 w-14 cursor-pointer rounded-lg border border-input bg-background p-1 shadow-xs/5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:bg-input/32"
          />
        )}
      </div>
    </>
  );
}

const deletionEffect = (issueCount: number) =>
  issueCount === 0
    ? "No issue has it."
    : `${issueCount} ${issueCount === 1 ? "issue loses" : "issues lose"} it. The issues themselves stay.`;

export function LabelsPanel({
  params,
  labels,
  readOnly,
}: {
  readonly params: ScopeParams;
  readonly labels: ReadonlyArray<CabriCodeAdminIssueLabel>;
  readonly readOnly: boolean;
}) {
  return (
    <div className="flex flex-col items-start gap-3">
      <FormDialog
        label="Create label"
        icon={<PlusIcon aria-hidden />}
        disabled={readOnly}
        title="Create label"
        description="Anyone who can edit issues in this scope can use it."
        successMessage="Label created"
        onSubmit={(fields) => createLabel(params, fields)}
      >
        <LabelFields />
      </FormDialog>
      <div className="w-full">
        <Table label="Labels" columns={COLUMNS}>
          {labels.length === 0 && (
            <EmptyRow columns={COLUMNS.length}>This scope has no labels yet.</EmptyRow>
          )}
          {labels.map((label) => (
            <tr key={label.id}>
              <Cell>
                <span className="flex items-center gap-2 font-medium">
                  <LabelSwatch color={label.color} />
                  {label.name}
                </span>
              </Cell>
              <Cell>
                <Badge>{label.issueCount}</Badge>
              </Cell>
              <Cell>
                <div className="flex justify-end gap-2">
                  <FormDialog
                    label="Edit"
                    accessibleLabel={`Edit label ${label.name}`}
                    size="sm"
                    disabled={readOnly}
                    title={`Edit ${label.name}`}
                    description="Every issue that has it shows the change."
                    submitLabel="Save"
                    successMessage="Label updated"
                    onSubmit={(fields) => updateLabel(params, label.id, fields)}
                  >
                    <LabelFields label={label} />
                  </FormDialog>
                  <ConfirmButton
                    label="Delete"
                    accessibleLabel={`Delete label ${label.name}`}
                    variant="danger"
                    disabled={readOnly}
                    title={`Delete ${label.name}?`}
                    description={deletionEffect(label.issueCount)}
                    successMessage="Label deleted"
                    onConfirm={() => deleteLabel(params, label.id)}
                  />
                </div>
              </Cell>
            </tr>
          ))}
        </Table>
      </div>
    </div>
  );
}
