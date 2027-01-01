import type { CabriCodeSandboxTemplate } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { callAdmin } from "../../lib/adminApi";
import { sandboxTemplatesQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { type NewSecret, SecretNotice } from "../integrations/SecretNotice";
import { QueryState } from "../QueryState";
import { Badge } from "../ui/badge";
import { Cell, EmptyRow, Table } from "../ui/table";
import { SandboxTemplateFields, sandboxTemplateOf } from "./SandboxTemplateFields";

const COLUMNS = ["Template", "Driver", "Machine", "Idle timeout", "Limits", "Status", ""];

export const createSandboxTemplate = (orgId: CabriCodeOrgId, fields: FormData) =>
  callAdmin((client) =>
    client.sandboxesAdmin.createTemplate({ params: { orgId }, payload: sandboxTemplateOf(fields) }),
  );
export const updateSandboxTemplate = (
  { orgId, id }: Pick<CabriCodeSandboxTemplate, "orgId" | "id">,
  fields: FormData,
) => {
  const { driver: _, ...payload } = sandboxTemplateOf(fields);
  return callAdmin((client) =>
    client.sandboxesAdmin.updateTemplate({ params: { orgId, templateId: id }, payload }),
  );
};
export const rotateSandboxSecret = ({
  orgId,
  id,
}: Pick<CabriCodeSandboxTemplate, "orgId" | "id">) =>
  callAdmin((client) => client.sandboxesAdmin.rotateSecret({ params: { orgId, templateId: id } }));
export const deleteSandboxTemplate = ({
  orgId,
  id,
}: Pick<CabriCodeSandboxTemplate, "orgId" | "id">) =>
  callAdmin((client) =>
    client.sandboxesAdmin.deleteTemplate({ params: { orgId, templateId: id } }),
  );

const machineOf = ({ cpuCores, memoryGb, diskGb, region }: CabriCodeSandboxTemplate["config"]) =>
  [
    cpuCores !== undefined && `${cpuCores} CPU`,
    memoryGb !== undefined && `${memoryGb} GB memory`,
    diskGb !== undefined && `${diskGb} GB disk`,
    region,
  ]
    .filter(Boolean)
    .join(" · ");

function TemplateRow({
  template,
  readOnly,
  onSecret,
}: {
  readonly template: CabriCodeSandboxTemplate;
  readonly readOnly: boolean;
  readonly onSecret: (secret: NewSecret) => void;
}) {
  const { name, config } = template;
  const machine = machineOf(config);
  return (
    <tr>
      <Cell className="min-w-56">
        <div className="font-medium">{name}</div>
        <div className="font-mono text-xs text-muted-foreground">{template.slug}</div>
        {template.description && (
          <div className="max-w-xs text-xs text-muted-foreground">{template.description}</div>
        )}
      </Cell>
      <Cell>
        <Badge mono>{template.driver}</Badge>
        <div className="mt-1 max-w-56 truncate font-mono text-xs text-muted-foreground">
          {new URL(template.provisionerUrl).host}
        </div>
      </Cell>
      <Cell className="min-w-40">
        {config.image && <div className="font-mono text-xs wrap-anywhere">{config.image}</div>}
        {machine && <div className="text-xs text-muted-foreground">{machine}</div>}
        {!config.image && !machine && (
          <span className="text-muted-foreground">Provisioner decides</span>
        )}
        {config.persistentUserVolume === false && (
          <div className="text-xs text-muted-foreground">Files are not kept</div>
        )}
        {config.injectRequesterCredentials === false && (
          <div className="text-xs text-muted-foreground">No personal provider keys</div>
        )}
      </Cell>
      <Cell className="whitespace-nowrap tabular-nums">{config.idleTimeoutMinutes} min</Cell>
      <Cell className="whitespace-nowrap tabular-nums">
        <div>{template.maxConcurrentPerUser} per person</div>
        <div className="text-xs text-muted-foreground">
          {template.maxConcurrentPerOrg} in the organization
        </div>
      </Cell>
      <Cell>
        <Badge tone={template.enabled ? "success" : "neutral"} dot>
          {template.enabled ? "Enabled" : "Disabled"}
        </Badge>
      </Cell>
      <Cell>
        {!readOnly && (
          <div className="flex justify-end gap-2">
            <FormDialog
              label="Edit"
              accessibleLabel={`Edit ${name}`}
              size="sm"
              title={`Edit ${name}`}
              description="Sandboxes that are active keep their machine and the end of their life. The signing secret stays as it is."
              submitLabel="Save"
              successMessage="Template updated"
              onSubmit={(fields) => updateSandboxTemplate(template, fields)}
            >
              <SandboxTemplateFields template={template} />
            </FormDialog>
            <ConfirmButton
              label="Rotate secret"
              accessibleLabel={`Rotate the secret of ${name}`}
              title={`Rotate the secret of ${name}?`}
              description="The old secret stops working at once. Until the provisioner has the new one, it cannot check requests, and what it reports is refused."
              successMessage="Signing secret rotated"
              onConfirm={async () => {
                const { signingSecret } = await rotateSandboxSecret(template);
                onSecret({ label: `Signing secret of ${name}`, secret: signingSecret });
              }}
            />
            <ConfirmButton
              label="Delete"
              accessibleLabel={`Delete ${name}`}
              variant="danger"
              title={`Delete ${name}?`}
              description="Nobody can launch from it any more. It has to have no active sandboxes; those that ended stay in the list. To pause it instead, disable it."
              successMessage="Template deleted"
              onConfirm={() => deleteSandboxTemplate(template)}
            />
          </div>
        )}
      </Cell>
    </tr>
  );
}

export function SandboxTemplates({
  orgId,
  readOnly,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly readOnly: boolean;
}) {
  const templates = useQuery(sandboxTemplatesQuery(orgId));
  const [secret, setSecret] = useState<NewSecret>();
  return (
    <section aria-label="Sandbox templates" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          Each template says what machine your own provisioner makes, for how long, and how many
          there may be at once.
        </p>
        {!readOnly && (
          <FormDialog
            label="Create template"
            icon={<PlusIcon aria-hidden />}
            variant="primary"
            title="Create a sandbox template"
            description="You get its signing secret once it is created."
            successMessage="Template created"
            onSubmit={(fields) => createSandboxTemplate(orgId, fields)}
            onSaved={({ template, signingSecret }) =>
              setSecret({ label: `Signing secret of ${template.name}`, secret: signingSecret })
            }
          >
            <SandboxTemplateFields />
          </FormDialog>
        )}
      </div>
      {secret && (
        <SecretNotice
          shown={secret}
          hint="The provisioner needs it to check the X-CabriCode-Signature-256 header, and to sign what it reports back."
          onDismiss={() => setSecret(undefined)}
        />
      )}
      <QueryState query={templates}>
        {(rows) => (
          <Table label="Sandbox templates" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>
                No template yet, so members cannot launch a sandbox.
              </EmptyRow>
            )}
            {rows.map((template) => (
              <TemplateRow
                key={template.id}
                template={template}
                readOnly={readOnly}
                onSecret={setSecret}
              />
            ))}
          </Table>
        )}
      </QueryState>
    </section>
  );
}
