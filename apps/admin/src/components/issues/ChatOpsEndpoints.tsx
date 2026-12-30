import type {
  CabriCodeChatOpsEndpoint,
  CabriCodeDispatchRule,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeChatOpsProvider } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import * as Redacted from "effect/Redacted";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { callAdmin } from "../../lib/adminApi";
import { text } from "../../lib/formFields";
import { chatOpsEndpointsQuery, dispatchRulesQuery, type ScopeParams } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { CopyButton } from "../CopyButton";
import { FormDialog } from "../FormDialog";
import { type NewSecret, SecretNotice } from "../integrations/SecretNotice";
import { QueryState } from "../QueryState";
import { Badge } from "../ui/badge";
import { Checkbox, Field, Input, NameField } from "../ui/field";
import { Select, type SelectOption } from "../ui/select";
import { Cell, EmptyRow, Table } from "../ui/table";
import { type AutomationProps, AutomationSection, LabelField } from "./AutomationSection";

const COLUMNS = ["Webhook", "Address", "On a message", "Status", ""];
const PROVIDERS: ReadonlyArray<SelectOption<CabriCodeChatOpsProvider>> = [
  { value: "slack", label: "Slack" },
  { value: "generic", label: "Generic HMAC" },
];

const endpointInput = (fields: FormData) => ({
  name: text(fields, "name"),
  defaultRuleId: text(fields, "defaultRuleId") || null,
  defaultLabel: text(fields, "defaultLabel") || null,
  enabled: fields.has("enabled"),
});
/** Only Slack's form has one. */
const secretInput = (fields: FormData) => {
  const secret = text(fields, "secret");
  return secret === "" ? {} : { secret: Redacted.make(secret) };
};

export const createEndpoint = ({ orgId, scopeKey }: ScopeParams, fields: FormData) =>
  callAdmin((client) =>
    client.issueDispatchAdmin.createEndpoint({
      params: { orgId },
      payload: {
        scopeKey,
        provider: text(fields, "provider") === "slack" ? "slack" : "generic",
        ...endpointInput(fields),
        ...secretInput(fields),
      },
    }),
  );
export const updateEndpoint = ({ orgId }: ScopeParams, endpointId: string, fields: FormData) =>
  callAdmin((client) =>
    client.issueDispatchAdmin.updateEndpoint({
      params: { orgId, endpointId },
      payload: endpointInput(fields),
    }),
  );
export const rotateEndpointSecret = (
  { orgId }: ScopeParams,
  endpointId: string,
  fields: FormData,
) =>
  callAdmin((client) =>
    client.issueDispatchAdmin.rotateEndpointSecret({
      params: { orgId, endpointId },
      payload: secretInput(fields),
    }),
  );
export const deleteEndpoint = ({ orgId }: ScopeParams, endpointId: string) =>
  callAdmin((client) =>
    client.issueDispatchAdmin.deleteEndpoint({ params: { orgId, endpointId } }),
  );

function SlackSecretField() {
  return (
    <div className="flex flex-col gap-1.5">
      <Field label="Signing secret">
        <Input
          name="secret"
          type="password"
          className="font-mono"
          required
          minLength={16}
          maxLength={256}
          autoComplete="off"
        />
      </Field>
      <p className="text-xs text-muted-foreground">
        Slack makes it: open your Slack app and copy it from Basic Information.
      </p>
    </div>
  );
}

export function EndpointFields({
  endpoint,
  labels,
  rules,
}: {
  readonly endpoint?: CabriCodeChatOpsEndpoint;
  readonly labels: AutomationProps["labels"];
  readonly rules: ReadonlyArray<CabriCodeDispatchRule>;
}) {
  const [provider, setProvider] = useState<CabriCodeChatOpsProvider>("slack");
  return (
    <>
      <NameField defaultValue={endpoint?.name} maxLength={120} />
      {endpoint === undefined && (
        <Select
          label="Provider"
          name="provider"
          options={PROVIDERS}
          value={provider}
          onChange={setProvider}
        />
      )}
      {endpoint === undefined && provider === "slack" && <SlackSecretField />}
      <Select<string | null>
        label="Default dispatch rule"
        name="defaultRuleId"
        options={[
          { value: null, label: "None: only file the issue" },
          ...rules.map(({ id, name }) => ({ value: id, label: name })),
        ]}
        defaultValue={endpoint?.defaultRuleId ?? null}
      />
      <LabelField
        name="defaultLabel"
        label="Default label (optional)"
        labels={labels}
        defaultValue={endpoint?.defaultLabel}
      />
      <Checkbox
        name="enabled"
        defaultChecked={endpoint?.enabled ?? true}
        label="Enabled: take messages at its address"
      />
    </>
  );
}

function RotateButton({
  params,
  endpoint: { id, name, provider },
  disabled,
  onRotated,
}: {
  readonly params: ScopeParams;
  readonly endpoint: CabriCodeChatOpsEndpoint;
  readonly disabled: boolean;
  readonly onRotated: (secret: string) => void;
}) {
  const slack = provider === "slack";
  return (
    <ConfirmButton
      label={slack ? "Replace secret" : "Rotate secret"}
      accessibleLabel={`${slack ? "Replace" : "Rotate"} the secret of ${name}`}
      disabled={disabled}
      title={slack ? `Replace the secret of ${name}?` : `Rotate the secret of ${name}?`}
      description="The old secret stops working at once. Messages signed with it are refused."
      successMessage={slack ? "Secret replaced" : "Secret rotated"}
      onConfirm={async (fields) => {
        const { secret } = await rotateEndpointSecret(params, id, fields);
        // Whoever typed Slack's secret has it.
        if (!slack) onRotated(secret);
      }}
    >
      {slack && <SlackSecretField />}
    </ConfirmButton>
  );
}

export function ChatOpsEndpoints({ params, labels, readOnly }: AutomationProps) {
  const endpoints = useQuery(chatOpsEndpointsQuery(params));
  const rules = useQuery(dispatchRulesQuery(params)).data ?? [];
  const [shown, setShown] = useState<NewSecret>();
  const show = (name: string, secret: string) =>
    setShown({ label: `Signing secret of ${name}`, secret });
  return (
    <AutomationSection
      title="ChatOps webhooks"
      description="Slack commands, mentions and signed requests from your own tools become issues in this scope."
      actions={
        <FormDialog
          label="Add webhook"
          icon={<PlusIcon aria-hidden />}
          disabled={readOnly}
          title="Add ChatOps webhook"
          description="You get its address, and the secret of a generic one, once it is added."
          successMessage="Webhook added"
          onSubmit={(fields) => createEndpoint(params, fields)}
          onSaved={({ endpoint, secret }) => {
            if (endpoint.provider === "generic") show(endpoint.name, secret);
          }}
        >
          <EndpointFields labels={labels} rules={rules} />
        </FormDialog>
      }
    >
      {shown && (
        <SecretNotice
          shown={shown}
          hint="The sender signs each request with it, in the X-CabriCode-Signature-256 header."
          onDismiss={() => setShown(undefined)}
        />
      )}
      <QueryState query={endpoints}>
        {(rows) => (
          <Table label="ChatOps webhooks" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>
                No webhooks yet. Issues come only from people and agents.
              </EmptyRow>
            )}
            {rows.map((endpoint) => {
              const { id, name, provider, url, defaultRuleId, defaultLabel, enabled } = endpoint;
              const rule = rules.find((candidate) => candidate.id === defaultRuleId);
              return (
                <tr key={id}>
                  <Cell className="min-w-36">
                    <div className="font-medium wrap-anywhere">{name}</div>
                    <div className="text-xs text-muted-foreground">
                      {PROVIDERS.find(({ value }) => value === provider)!.label}
                    </div>
                  </Cell>
                  <Cell className="min-w-48">
                    <div className="flex flex-col items-start gap-1.5">
                      <span className="font-mono text-xs break-all">{url}</span>
                      <CopyButton
                        text={url}
                        accessibleLabel={`Copy the address of ${name}`}
                        successMessage="Address copied to clipboard"
                      />
                    </div>
                  </Cell>
                  <Cell className="min-w-36">
                    <div className="flex flex-wrap items-center gap-1.5">
                      Files an issue
                      {defaultLabel !== null && <Badge>{defaultLabel}</Badge>}
                    </div>
                    {rule && (
                      <div className="text-xs wrap-anywhere text-muted-foreground">
                        Runs {rule.name}
                      </div>
                    )}
                  </Cell>
                  <Cell>
                    <Badge tone={enabled ? "success" : "neutral"} dot>
                      {enabled ? "Enabled" : "Disabled"}
                    </Badge>
                  </Cell>
                  <Cell>
                    <div className="flex justify-end gap-2">
                      <FormDialog
                        label="Edit"
                        accessibleLabel={`Edit webhook ${name}`}
                        size="sm"
                        disabled={readOnly}
                        title={`Edit ${name}`}
                        description="Its address and secret stay as they are."
                        submitLabel="Save"
                        successMessage="Webhook updated"
                        onSubmit={(fields) => updateEndpoint(params, id, fields)}
                      >
                        <EndpointFields endpoint={endpoint} labels={labels} rules={rules} />
                      </FormDialog>
                      <RotateButton
                        params={params}
                        endpoint={endpoint}
                        disabled={readOnly}
                        onRotated={(secret) => show(name, secret)}
                      />
                      <ConfirmButton
                        label="Delete"
                        accessibleLabel={`Delete webhook ${name}`}
                        variant="danger"
                        disabled={readOnly}
                        title={`Delete ${name}?`}
                        description="Its address stops answering. Issues it filed stay."
                        successMessage="Webhook deleted"
                        onConfirm={() => deleteEndpoint(params, id)}
                      />
                    </div>
                  </Cell>
                </tr>
              );
            })}
          </Table>
        )}
      </QueryState>
    </AutomationSection>
  );
}
