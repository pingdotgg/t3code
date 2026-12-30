import type { CabriCodeAdminOrgSkill, CabriCodeAdminTeam } from "@t3tools/contracts/cabricodeAdmin";
import {
  CABRICODE_ORG_SKILL_CONTENT_MAX_BYTES,
  type CabriCodeOrgSkillKind,
  type CabriCodeOrgSkillModelPolicy,
} from "@t3tools/contracts/cabricodeCloud";
import { useState } from "react";

import { list, rawText, text } from "../../lib/formFields";
import { cn } from "../../lib/utils";
import { Checkbox, Field, Input, Textarea } from "../ui/field";
import { Select } from "../ui/select";

export const KINDS: ReadonlyArray<{
  readonly value: CabriCodeOrgSkillKind;
  readonly label: string;
  readonly plural: string;
  readonly placeholder: string;
}> = [
  {
    value: "skill",
    label: "Skill",
    plural: "Skills",
    placeholder:
      "# Code review\n\nUse this when asked to review a change.\n\n1. Read the whole diff first.\n2. Look for missing tests.",
  },
  {
    value: "prompt",
    label: "Prompt",
    plural: "Prompts",
    placeholder:
      "Write the release notes for the changes since the last tag.\nGroup them by feature, and leave out refactoring.",
  },
  {
    value: "agent_profile",
    label: "Agent profile",
    plural: "Agent profiles",
    placeholder:
      "You are a careful backend engineer.\nAsk before you change a database schema.\nPrefer small pull requests.",
  },
];

/** The scope that is no team. Not null, which a `Select` shows as if nothing was chosen. */
export const ORG_WIDE = "org-wide";

const bytesOf = (content: string) => new TextEncoder().encode(content).byteLength;
const kibibytes = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;

export const slugOf = (name: string) =>
  name
    .normalize("NFKD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replace(/^-/u, "")
    .slice(0, 63)
    .replace(/-$/u, "");

const modelPolicyOf = (fields: FormData): CabriCodeOrgSkillModelPolicy | null => {
  const allowedModels = list(fields, "allowedModels");
  const blockedModels = list(fields, "blockedModels");
  const preferredProvider = text(fields, "preferredProvider");
  const preferredModel = text(fields, "preferredModel");
  const policy = {
    ...(allowedModels.length > 0 && { allowedModels }),
    ...(blockedModels.length > 0 && { blockedModels }),
    ...(preferredProvider && { preferredProvider }),
    ...(preferredModel && { preferredModel }),
  };
  return Object.keys(policy).length > 0 ? policy : null;
};

/** What the API takes for the fields of `SkillFields`. */
export const skillOf = (fields: FormData) => ({
  name: text(fields, "name"),
  slug: text(fields, "slug"),
  kind: KINDS.find(({ value }) => value === fields.get("kind"))?.value ?? "skill",
  teamId: fields.get("scope") === ORG_WIDE ? null : text(fields, "scope"),
  description: text(fields, "description"),
  content: rawText(fields, "content"),
  modelPolicy: modelPolicyOf(fields),
  enabled: fields.has("enabled"),
});

export function SkillFields({
  skill,
  teams,
}: {
  readonly skill?: CabriCodeAdminOrgSkill;
  readonly teams: ReadonlyArray<CabriCodeAdminTeam>;
}) {
  const [kind, setKind] = useState<CabriCodeOrgSkillKind>(skill?.kind ?? "skill");
  const [name, setName] = useState(skill?.name ?? "");
  // Follows the name until someone writes their own; a saved one never moves by itself.
  const [ownSlug, setOwnSlug] = useState(skill?.slug);
  const [content, setContent] = useState(skill?.content ?? "");
  const bytes = bytesOf(content);
  const tooLong = bytes > CABRICODE_ORG_SKILL_CONTENT_MAX_BYTES;
  const policy = skill?.modelPolicy;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name">
          <Input
            name="name"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder="Code review"
            required
            maxLength={120}
            pattern=".*\S.*"
            autoComplete="off"
          />
        </Field>
        <Field label="Slug">
          <Input
            name="slug"
            value={ownSlug ?? slugOf(name)}
            onChange={(event) => setOwnSlug(event.currentTarget.value)}
            placeholder="code-review"
            required
            maxLength={63}
            pattern="[a-z0-9][a-z0-9\-]*"
            title="Lowercase letters, digits and -, starting with a letter or a digit"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Select
          label="Kind"
          name="kind"
          options={KINDS}
          defaultValue={skill?.kind ?? "skill"}
          onChange={setKind}
        />
        <Select<string>
          label="Scope"
          name="scope"
          options={[
            { value: ORG_WIDE, label: "Org-wide" },
            ...teams.map((team) => ({ value: team.id, label: team.name })),
          ]}
          defaultValue={skill?.teamId ?? ORG_WIDE}
        />
      </div>
      <Field label="Description (optional)">
        <Input
          name="description"
          defaultValue={skill?.description}
          placeholder="When to use it, in a sentence"
          maxLength={500}
          autoComplete="off"
        />
      </Field>
      <div className="flex flex-col gap-2">
        <Field label="Content (Markdown)">
          <Textarea
            ref={(field) => field?.setCustomValidity(tooLong ? "Use at most 128 KiB." : "")}
            name="content"
            value={content}
            onChange={(event) => setContent(event.currentTarget.value)}
            placeholder={KINDS.find(({ value }) => value === kind)?.placeholder}
            required
            rows={12}
            className="font-mono"
            spellCheck={false}
          />
        </Field>
        <p
          className={cn(
            "text-xs tabular-nums",
            tooLong ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        >
          {content.length.toLocaleString("en")} characters, {kibibytes(bytes)} of 128 KiB. Do not
          put secrets here: it is copied to machines as plain text.
        </p>
      </div>
      <details open={policy != null}>
        <summary className="w-fit cursor-pointer rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Model policy (optional)
        </summary>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <p className="text-xs text-muted-foreground sm:col-span-2">
            Which models this was written for. It is saved beside the content as advice, and
            CabriCode does not enforce it.
          </p>
          {(
            [
              ["Allowed models", "allowedModels", "claude-opus-5-6, gpt-6"],
              ["Blocked models", "blockedModels", "claude-haiku-5-5"],
            ] as const
          ).map(([label, field, placeholder]) => (
            <Field key={field} label={label}>
              <Input
                name={field}
                defaultValue={policy?.[field]?.join(", ")}
                placeholder={placeholder}
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
          ))}
          {(
            [
              ["Preferred provider", "preferredProvider", "claudeAgent"],
              ["Preferred model", "preferredModel", "claude-opus-5-6"],
            ] as const
          ).map(([label, field, placeholder]) => (
            <Field key={field} label={label}>
              <Input
                name={field}
                defaultValue={policy?.[field]}
                placeholder={placeholder}
                maxLength={200}
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
          ))}
        </div>
      </details>
      <Checkbox label="Enabled" name="enabled" defaultChecked={skill?.enabled ?? true} />
    </>
  );
}
