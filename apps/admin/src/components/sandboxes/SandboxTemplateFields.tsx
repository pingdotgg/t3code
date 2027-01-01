import type {
  CabriCodeSandboxTemplate,
  CabriCodeSandboxTemplateCreateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeValidationError } from "@t3tools/contracts/cabricodeCloud";

import { ACCESS_LEVELS } from "../../lib/access";
import { rawText, text } from "../../lib/formFields";
import { Checkbox, Field, Input, Textarea } from "../ui/field";
import { Select } from "../ui/select";

const lines = (fields: FormData, name: string) =>
  rawText(fields, name)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

/** What the API takes for the fields below. What is left empty is left out. */
export const sandboxTemplateOf = (
  fields: FormData,
): Required<CabriCodeSandboxTemplateCreateInput> => {
  const size = (name: "cpuCores" | "memoryGb" | "diskGb") =>
    text(fields, name) && { [name]: Number(text(fields, name)) };
  const word = (name: "image" | "region") => text(fields, name) && { [name]: text(fields, name) };
  const allowedRepos = lines(fields, "allowedRepos");
  const variables = lines(fields, "envDefaults").map((line) => {
    const at = line.indexOf("=");
    if (!/^[A-Za-z_]\w*\s*=/.test(line)) {
      throw new CabriCodeValidationError({
        detail: `Write each variable as NAME=value, with letters, digits and _ in its name: “${line}”.`,
      });
    }
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
  });
  return {
    name: text(fields, "name"),
    slug: text(fields, "slug"),
    description: text(fields, "description"),
    driver: "webhook",
    provisionerUrl: text(fields, "provisionerUrl"),
    config: {
      ...word("image"),
      ...size("cpuCores"),
      ...size("memoryGb"),
      ...size("diskGb"),
      ...word("region"),
      idleTimeoutMinutes: Number(text(fields, "idleTimeoutMinutes")),
      maxLifetimeMinutes: Number(text(fields, "maxLifetimeMinutes")),
      ...(allowedRepos.length > 0 && { allowedRepos }),
      ...(variables.length > 0 && { envDefaults: Object.fromEntries(variables) }),
      persistentUserVolume: fields.has("persistentUserVolume"),
      injectRequesterCredentials: fields.has("injectRequesterCredentials"),
    },
    maxConcurrentPerUser: Number(text(fields, "maxConcurrentPerUser")),
    maxConcurrentPerOrg: Number(text(fields, "maxConcurrentPerOrg")),
    defaultGrantAccessLevel:
      ACCESS_LEVELS.find(({ value }) => value === fields.get("defaultGrantAccessLevel"))?.value ??
      "operate",
    enabled: fields.has("enabled"),
  };
};

function NumberField({
  label,
  name,
  defaultValue,
  min,
  max,
  whole = false,
}: {
  readonly label: string;
  readonly name: string;
  readonly defaultValue: number | undefined;
  readonly min?: number;
  readonly max: number;
  /** Such a number is required, and any other one may be left empty. */
  readonly whole?: boolean;
}) {
  return (
    <Field label={label}>
      <Input
        name={name}
        type="number"
        inputMode={whole ? "numeric" : "decimal"}
        defaultValue={defaultValue}
        min={min ?? 0.1}
        max={max}
        step={whole ? 1 : "any"}
        required={whole}
      />
    </Field>
  );
}

export function SandboxTemplateFields({
  template,
}: {
  readonly template?: CabriCodeSandboxTemplate;
}) {
  const config = template?.config;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name">
          <Input
            name="name"
            defaultValue={template?.name}
            required
            maxLength={120}
            pattern=".*\S.*"
            placeholder="Node 24"
            autoComplete="off"
          />
        </Field>
        <Field label="Slug">
          <Input
            name="slug"
            defaultValue={template?.slug}
            required
            maxLength={63}
            pattern="[a-z0-9][a-z0-9\-]*"
            title="Lowercase letters, digits and -, starting with a letter or digit"
            placeholder="node-24"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      </div>
      <Field label="Description (optional)">
        <Input
          name="description"
          defaultValue={template?.description}
          maxLength={500}
          autoComplete="off"
        />
      </Field>
      <div className="flex flex-col gap-1.5">
        <Field label="Provisioner URL">
          <Input
            name="provisionerUrl"
            type="url"
            defaultValue={template?.provisionerUrl}
            required
            maxLength={2048}
            placeholder="https://sandboxes.example.com/hook"
            className="font-mono"
            autoComplete="off"
          />
        </Field>
        <p className="text-xs text-muted-foreground">
          Your webhook that creates and stops the machines. It gets signed requests, and has to be
          on a public address.
        </p>
      </div>
      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="sr-only">Machine</legend>
        <Field label="Image (optional)">
          <Input
            name="image"
            defaultValue={config?.image}
            maxLength={512}
            placeholder="ubuntu:24.04"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Field label="Region (optional)">
          <Input
            name="region"
            defaultValue={config?.region}
            maxLength={120}
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <div className="grid grid-cols-3 gap-4 sm:col-span-2">
          <NumberField
            label="CPU cores"
            name="cpuCores"
            defaultValue={config?.cpuCores}
            max={256}
          />
          <NumberField
            label="Memory, GB"
            name="memoryGb"
            defaultValue={config?.memoryGb}
            max={4096}
          />
          <NumberField label="Disk, GB" name="diskGb" defaultValue={config?.diskGb} max={65_536} />
        </div>
      </fieldset>
      <fieldset className="grid grid-cols-2 items-end gap-4">
        <legend className="sr-only">Limits</legend>
        <NumberField
          label="Idle timeout, minutes"
          name="idleTimeoutMinutes"
          defaultValue={config?.idleTimeoutMinutes ?? 60}
          min={5}
          max={1440}
          whole
        />
        <NumberField
          label="Longest life, minutes"
          name="maxLifetimeMinutes"
          defaultValue={config?.maxLifetimeMinutes ?? 480}
          min={15}
          max={10_080}
          whole
        />
        <NumberField
          label="Active per person"
          name="maxConcurrentPerUser"
          defaultValue={template?.maxConcurrentPerUser ?? 2}
          min={1}
          max={20}
          whole
        />
        <NumberField
          label="Active in the organization"
          name="maxConcurrentPerOrg"
          defaultValue={template?.maxConcurrentPerOrg ?? 10}
          min={1}
          max={500}
          whole
        />
        <p className="col-span-2 text-xs text-muted-foreground">
          Both limits count active sandboxes from every template of the organization.
        </p>
      </fieldset>
      <Field label="Allowed repositories, one per line (optional)">
        <Textarea
          name="allowedRepos"
          defaultValue={config?.allowedRepos?.join("\n")}
          rows={2}
          placeholder="https://github.com/acme"
          className="font-mono"
          spellCheck={false}
        />
      </Field>
      <div className="flex flex-col gap-1.5">
        <Field label="Environment variables, one NAME=value per line (optional)">
          <Textarea
            name="envDefaults"
            defaultValue={Object.entries(config?.envDefaults ?? {})
              .map(([name, value]) => `${name}=${value}`)
              .join("\n")}
            rows={2}
            placeholder="CI=1"
            className="font-mono"
            spellCheck={false}
          />
        </Field>
        <p className="text-xs text-muted-foreground">
          Not for secrets: every admin of the organization and its compliance tokens can read them.
        </p>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="sr-only">Whoever launches it</legend>
        <Checkbox
          label="Keep each person's files from one sandbox to the next"
          name="persistentUserVolume"
          defaultChecked={config?.persistentUserVolume ?? true}
        />
        <Checkbox
          label="Give it the provider keys of whoever launches it"
          name="injectRequesterCredentials"
          defaultChecked={config?.injectRequesterCredentials ?? true}
        />
        <p className="text-xs text-muted-foreground">
          The keys are those that person saved in their account. The provisioner receives them.
        </p>
      </fieldset>
      <div className="flex flex-col gap-2">
        <Select
          label="Suggested access level"
          name="defaultGrantAccessLevel"
          options={ACCESS_LEVELS}
          defaultValue={template?.defaultGrantAccessLevel ?? "operate"}
        />
        <p className="text-xs text-muted-foreground">
          For whoever shares a sandbox with others. Launching one grants nobody access.
        </p>
      </div>
      <Checkbox
        label="Enabled: members can launch it"
        name="enabled"
        defaultChecked={template?.enabled ?? true}
      />
    </>
  );
}
