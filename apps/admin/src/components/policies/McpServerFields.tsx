import type {
  CabriCodeOrgMcpServer,
  CabriCodeOrgMcpServerConfig,
  CabriCodeOrgMcpServerCreateInput,
  CabriCodeOrgMcpServerPolicyMode,
} from "@t3tools/contracts/cabricodeAdmin";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { rawText, text } from "../../lib/formFields";
import { Button } from "../ui/button";
import { Checkbox, Field, Input, LABEL, Textarea } from "../ui/field";
import { Select, type SelectOption } from "../ui/select";

type Transport = CabriCodeOrgMcpServerConfig["transport"];
type Variable = { readonly name: string; readonly value: string };

const MAX_VARIABLES = 50;
export const TRANSPORTS: ReadonlyArray<SelectOption<Transport>> = [
  { value: "http", label: "HTTP" },
  { value: "stdio", label: "Command (stdio)" },
];
export const POLICY_MODES: ReadonlyArray<SelectOption<CabriCodeOrgMcpServerPolicyMode>> = [
  { value: "approved", label: "Approved" },
  { value: "required", label: "Required" },
  { value: "blocked", label: "Blocked" },
];

/** What the API takes for the fields of `McpServerFields`. */
export const mcpServerOf = (fields: FormData): Required<CabriCodeOrgMcpServerCreateInput> => {
  const values = fields.getAll("variableValue");
  const variables = fields.getAll("variableName").map((name, index) => ({
    name: String(name).trim(),
    value: String(values[index]),
  }));
  return {
    name: text(fields, "name"),
    config:
      fields.get("transport") === "stdio"
        ? {
            transport: "stdio",
            command: text(fields, "command"),
            args: rawText(fields, "args")
              .split(/\r?\n/u)
              .filter((line) => line.trim() !== ""),
            env: variables,
          }
        : { transport: "http", url: text(fields, "url"), headers: variables },
    policyMode:
      POLICY_MODES.find(({ value }) => value === fields.get("policyMode"))?.value ?? "approved",
    description: text(fields, "description") || null,
    enabled: fields.has("enabled"),
  };
};

/** Each row has one name and one value, in the order they are shown. */
function Variables({
  transport,
  saved,
}: {
  readonly transport: Transport;
  readonly saved: ReadonlyArray<Variable>;
}) {
  const [rows, setRows] = useState<
    ReadonlyArray<{ readonly id: number; readonly from?: Variable }>
  >(() => saved.map((from, id) => ({ id, from })));
  const { title, kind, name, value } =
    transport === "http"
      ? {
          title: "Headers (optional)",
          kind: "header",
          name: "Authorization",
          value: "Bearer ${GITHUB_TOKEN}",
        }
      : {
          title: "Environment variables (optional)",
          kind: "variable",
          name: "GITHUB_TOKEN",
          value: "${GITHUB_TOKEN}",
        };
  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className={`${LABEL} mb-2`}>{title}</legend>
      {rows.map(({ id, from }, index) => (
        <div
          key={id}
          role="group"
          aria-label={`${kind} ${index + 1}`}
          className="grid items-end gap-2 rounded-lg border p-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] sm:rounded-none sm:border-0 sm:p-0"
        >
          <Field label="Name">
            <Input
              name="variableName"
              defaultValue={from?.name}
              placeholder={name}
              required
              maxLength={128}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Value">
            <Input
              name="variableValue"
              defaultValue={from?.value}
              placeholder={value}
              maxLength={4096}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Button
            aria-label={`Remove ${kind} ${index + 1}`}
            onClick={() => setRows(rows.filter((row) => row.id !== id))}
          >
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button
          size="sm"
          disabled={rows.length >= MAX_VARIABLES}
          onClick={() => setRows([...rows, { id: Math.max(-1, ...rows.map(({ id }) => id)) + 1 }])}
        >
          <PlusIcon aria-hidden />
          Add {kind}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Everyone can read the policy. For a secret, write{" "}
        <code className="font-mono">{"${NAME}"}</code>: each machine fills in its own variable of
        that name, and leaves the server out while it has none.
      </p>
    </fieldset>
  );
}

export function McpServerFields({ server }: { readonly server?: CabriCodeOrgMcpServer }) {
  const saved = server?.config;
  const [transport, setTransport] = useState<Transport>(saved?.transport ?? "http");
  const stdio = saved?.transport === "stdio" ? saved : undefined;
  const http = saved?.transport === "http" ? saved : undefined;
  return (
    <>
      <Field label="Name">
        <Input
          name="name"
          defaultValue={server?.name}
          placeholder="github"
          required
          maxLength={48}
          pattern="[a-z][a-z0-9_\-]*"
          title="Lowercase letters, digits, - and _, starting with a letter"
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      <Select
        label="Transport"
        name="transport"
        options={TRANSPORTS}
        defaultValue={saved?.transport ?? "http"}
        onChange={setTransport}
      />
      {transport === "http" ? (
        <Field label="URL">
          <Input
            name="url"
            defaultValue={http?.url}
            placeholder="https://mcp.example.com/mcp"
            required
            maxLength={2048}
            pattern="\s*[Hh][Tt][Tt][Pp][Ss]?://.*"
            title="An https:// address, or http:// for localhost"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      ) : (
        <>
          <Field label="Command">
            <Input
              name="command"
              defaultValue={stdio?.command}
              placeholder="npx"
              required
              maxLength={1024}
              pattern=".*\S.*"
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Arguments, one per line (optional)">
            <Textarea
              name="args"
              defaultValue={stdio?.args.join("\n")}
              placeholder={"-y\n@example/mcp-server"}
              rows={3}
              className="font-mono"
              spellCheck={false}
            />
          </Field>
        </>
      )}
      <Variables
        key={transport}
        transport={transport}
        saved={(transport === "http" ? http?.headers : stdio?.env) ?? []}
      />
      <div className="flex flex-col gap-2">
        <Select
          label="Policy mode"
          name="policyMode"
          options={POLICY_MODES}
          defaultValue={server?.policyMode ?? "approved"}
        />
        <p className="text-xs text-muted-foreground">
          Machines get approved and required servers alike. A blocked one is left out, and only an
          allowlist keeps people from adding it themselves.
        </p>
      </div>
      <Field label="Description (optional)">
        <Input
          name="description"
          defaultValue={server?.description ?? undefined}
          maxLength={500}
          autoComplete="off"
        />
      </Field>
      <Checkbox label="Enabled" name="enabled" defaultChecked={server?.enabled ?? true} />
    </>
  );
}
