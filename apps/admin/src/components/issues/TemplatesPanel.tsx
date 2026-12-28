import type {
  CabriCodeAdminIssueLabel,
  CabriCodeAdminIssueTemplate,
} from "@t3tools/contracts/cabricodeAdmin";
import { PlusIcon } from "lucide-react";

import { callAdmin } from "../../lib/adminApi";
import { rawText, text } from "../../lib/formFields";
import type { ScopeParams } from "../../lib/queries";
import { cn } from "../../lib/utils";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { Badge } from "../ui/badge";
import { Checkbox, Field, Input, LABEL, NameField, Textarea } from "../ui/field";
import { Cell, EmptyRow, Table } from "../ui/table";
import { LabelSwatch } from "./LabelsPanel";

const COLUMNS = ["Template", "Title prefix", "Labels", ""];

const templateInput = (fields: FormData) => ({
  name: text(fields, "name"),
  description: text(fields, "description") || null,
  // As typed: `Bug: ` ends in a space, and spaces open a code block in the body.
  titlePrefix: rawText(fields, "titlePrefix") || null,
  body: rawText(fields, "body"),
  labelIds: fields.getAll("labelIds").filter((id) => typeof id === "string"),
});

export const createTemplate = (params: ScopeParams, fields: FormData) =>
  callAdmin((client) =>
    client.issueConfig.createTemplate({ params, payload: templateInput(fields) }),
  );

export const replaceTemplate = (params: ScopeParams, templateId: string, fields: FormData) =>
  callAdmin((client) =>
    client.issueConfig.replaceTemplate({
      params: { ...params, templateId },
      payload: templateInput(fields),
    }),
  );

export const deleteTemplate = (params: ScopeParams, templateId: string) =>
  callAdmin((client) => client.issueConfig.deleteTemplate({ params: { ...params, templateId } }));

function TemplateFields({
  template,
  labels,
}: {
  readonly template?: CabriCodeAdminIssueTemplate;
  readonly labels: ReadonlyArray<CabriCodeAdminIssueLabel>;
}) {
  return (
    <>
      <NameField defaultValue={template?.name} />
      <Field label="Description (optional)">
        <Input
          name="description"
          defaultValue={template?.description ?? ""}
          maxLength={500}
          autoComplete="off"
        />
      </Field>
      <Field label="Title prefix (optional)">
        <Input
          name="titlePrefix"
          defaultValue={template?.titlePrefix ?? ""}
          maxLength={200}
          placeholder="Bug: "
          autoComplete="off"
        />
      </Field>
      <Field label="Body (Markdown)">
        <Textarea
          name="body"
          className="font-mono"
          rows={10}
          defaultValue={template?.body}
          maxLength={65_536}
        />
      </Field>
      <fieldset className="flex flex-col gap-1.5">
        <legend className={cn(LABEL, "pb-2")}>Labels</legend>
        {labels.length === 0 && (
          <p className="text-muted-foreground">This scope has no labels yet.</p>
        )}
        <div className="flex max-h-40 flex-wrap gap-x-4 gap-y-1.5 overflow-y-auto">
          {labels.map((label) => (
            <Checkbox
              key={label.id}
              name="labelIds"
              value={label.id}
              defaultChecked={template?.labelIds.includes(label.id)}
              label={
                <span className="flex items-center gap-1.5">
                  <LabelSwatch color={label.color} />
                  {label.name}
                </span>
              }
            />
          ))}
        </div>
      </fieldset>
    </>
  );
}

export function TemplatesPanel({
  params,
  templates,
  labels,
  readOnly,
}: {
  readonly params: ScopeParams;
  readonly templates: ReadonlyArray<CabriCodeAdminIssueTemplate>;
  readonly labels: ReadonlyArray<CabriCodeAdminIssueLabel>;
  readonly readOnly: boolean;
}) {
  return (
    <div className="flex flex-col items-start gap-3">
      <FormDialog
        label="Create template"
        icon={<PlusIcon aria-hidden />}
        disabled={readOnly}
        title="Create template"
        description="People can start a new issue in this scope from it."
        successMessage="Template created"
        onSubmit={(fields) => createTemplate(params, fields)}
      >
        <TemplateFields labels={labels} />
      </FormDialog>
      <div className="w-full">
        <Table label="Templates" columns={COLUMNS}>
          {templates.length === 0 && (
            <EmptyRow columns={COLUMNS.length}>This scope has no templates yet.</EmptyRow>
          )}
          {templates.map((template) => (
            <tr key={template.id}>
              <Cell>
                <div className="font-medium">{template.name}</div>
                {template.description && (
                  <div className="max-w-80 text-xs wrap-break-word text-muted-foreground">
                    {template.description}
                  </div>
                )}
              </Cell>
              <Cell className="font-mono text-xs">{template.titlePrefix ?? "None"}</Cell>
              <Cell>
                <div className="flex flex-wrap gap-1">
                  {labels
                    .filter(({ id }) => template.labelIds.includes(id))
                    .map(({ id, name, color }) => (
                      <Badge key={id}>
                        <LabelSwatch color={color} />
                        {name}
                      </Badge>
                    ))}
                </div>
              </Cell>
              <Cell>
                <div className="flex justify-end gap-2">
                  <FormDialog
                    label="Edit"
                    accessibleLabel={`Edit template ${template.name}`}
                    size="sm"
                    disabled={readOnly}
                    title={`Edit ${template.name}`}
                    description="Issues already made from it do not change."
                    submitLabel="Save"
                    successMessage="Template updated"
                    onSubmit={(fields) => replaceTemplate(params, template.id, fields)}
                  >
                    <TemplateFields template={template} labels={labels} />
                  </FormDialog>
                  <ConfirmButton
                    label="Delete"
                    accessibleLabel={`Delete template ${template.name}`}
                    variant="danger"
                    disabled={readOnly}
                    title={`Delete ${template.name}?`}
                    description="Issues already made from it do not change."
                    successMessage="Template deleted"
                    onConfirm={() => deleteTemplate(params, template.id)}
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
