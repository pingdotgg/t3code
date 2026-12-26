import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { parse as parseYaml } from "yaml";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueTemplate } from "@t3tools/contracts/issue";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";

import type * as Issues from "./issues.graphql.ts";
import { toIssueTemplates } from "./gitHubIssueJson.ts";

const YamlScalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value) => String(value),
      encode: (value) => value,
    }),
  ),
);
// GitHub accepts a blank `-` item, which YAML reads as null, in names and dropdown options.
const Names = Schema.Union([YamlScalar, Schema.Array(Schema.NullOr(YamlScalar))]);
const FormOption = Schema.Union([
  YamlScalar,
  Schema.Struct({ label: YamlScalar, required: Schema.optional(Schema.Boolean) }),
]);
const FormField = Schema.Struct({
  type: Schema.String,
  id: Schema.optional(Schema.String),
  attributes: Schema.optional(
    Schema.Struct({
      label: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
      value: Schema.optional(YamlScalar),
      placeholder: Schema.optional(YamlScalar),
      render: Schema.optional(YamlScalar),
      multiple: Schema.optional(Schema.Boolean),
      default: Schema.optional(Schema.Union([Schema.Int, Schema.Array(Schema.Int)])),
      options: Schema.optional(Schema.Array(Schema.NullOr(FormOption))),
    }),
  ),
  validations: Schema.optional(
    Schema.Struct({
      required: Schema.optional(Schema.Boolean),
      accept: Schema.optional(Schema.String),
    }),
  ),
});
const decodeForm = Schema.decodeUnknownSync(
  Schema.Struct({
    name: TrimmedNonEmptyString,
    description: Schema.String,
    title: Schema.optional(Schema.String),
    labels: Schema.optional(Names),
    assignees: Schema.optional(Names),
    body: Schema.Array(FormField),
  }),
);
const decodeConfig = Schema.decodeUnknownSync(
  Schema.Struct({ blank_issues_enabled: Schema.optional(Schema.Boolean) }),
);

function names(value: typeof Names.Type | undefined): ReadonlyArray<string> {
  return (typeof value === "string" ? value.split(",") : (value ?? []))
    .map((name) => name?.trim() ?? "")
    .filter((name) => name.length > 0);
}

function fieldMarkdown(field: typeof FormField.Type): string {
  const attributes = field.attributes;
  if (field.type === "markdown") return attributes?.value ?? "";

  const sections = [`### ${attributes?.label ?? field.id ?? field.type}`];
  if (attributes?.description) sections.push(attributes.description);
  if (field.validations?.required) sections.push("Required.");
  if (attributes?.placeholder)
    sections.push(`Example:\n> ${attributes.placeholder.trim().replaceAll("\n", "\n> ")}`);
  if (attributes?.render) sections.push(`Format: ${attributes.render}`);
  if (field.validations?.accept) sections.push(`Accepted files: ${field.validations.accept}`);

  const options = attributes?.options ?? [];
  if (field.type === "checkboxes") {
    sections.push(
      options
        .flatMap((option) => {
          if (option === null) return [];
          const label = typeof option === "string" ? option : option.label;
          const required = typeof option !== "string" && option.required;
          return `- [ ] ${label}${required ? " (required)" : ""}`;
        })
        .join("\n"),
    );
  } else if (field.type === "dropdown") {
    const defaults = attributes?.default;
    const defaultIndices = typeof defaults === "number" ? [defaults] : (defaults ?? []);
    sections.push(attributes?.multiple ? "Choose one or more:" : "Choose one:");
    sections.push(
      options
        .flatMap((option, index) => {
          if (option === null) return [];
          const label = typeof option === "string" ? option : option.label;
          return `- ${label}${defaultIndices.includes(index) ? " (default)" : ""}`;
        })
        .join("\n"),
    );
  }
  if (attributes?.value) sections.push(attributes.value);
  return sections.filter(Boolean).join("\n\n");
}

export const readIssueTemplates = Effect.fnUntraced(function* (
  repository: NonNullable<Issues.IssueTemplates.Result["repository"]>,
) {
  const templates = new Map<string, IssueTemplate>(
    toIssueTemplates(repository).map((template) => [
      template.key.slice(template.key.lastIndexOf("/") + 1),
      template,
    ]),
  );
  let blankIssuesEnabled = true;
  const directory = repository.templateDirectory;
  for (const entry of directory?.__typename === "Tree" ? (directory.entries ?? []) : []) {
    if (!/\.ya?ml$/i.test(entry.name)) continue;
    const blob = entry.object;
    if (blob?.__typename !== "Blob" || blob.isTruncated || blob.text === null) {
      return yield* new IssueTrackerError({
        tracker: IssueTrackerKind.make("github"),
        operation: "listTemplates",
        reason: "failed",
        detail: "GitHub returned incomplete issue template contents.",
      });
    }
    const text = blob.text;
    const isConfig = /^config\.ya?ml$/i.test(entry.name);
    const parsed = yield* Effect.try({
      try: () => {
        // Empty YAML keys parse as null; omit them on mappings so optional keys stay optional.
        // GitHub also accepts a repeated key and uses its last value.
        const document: unknown = parseYaml(
          text,
          function (this: unknown, _key, value) {
            return !Array.isArray(this) && value === null ? undefined : value;
          },
          { uniqueKeys: false },
        );
        if (isConfig) {
          return { config: decodeConfig(document ?? {}) };
        }
        return { form: decodeForm(document) };
      },
      catch: (cause) =>
        new IssueTrackerError({
          tracker: IssueTrackerKind.make("github"),
          operation: "listTemplates",
          reason: "failed",
          detail: "The repository has an unreadable issue template or configuration.",
          cause,
        }),
    }).pipe(Effect.result);
    if (Result.isFailure(parsed)) {
      if (isConfig) return yield* parsed.failure;
      continue;
    }
    if (parsed.success.config !== undefined) {
      blankIssuesEnabled = parsed.success.config.blank_issues_enabled ?? true;
    } else if (parsed.success.form !== undefined) {
      const form = parsed.success.form;
      templates.set(entry.name, {
        key: entry.name,
        name: form.name,
        about: form.description,
        title: form.title ?? "",
        labels: names(form.labels),
        assignees: names(form.assignees),
        body: form.body.map(fieldMarkdown).filter(Boolean).join("\n\n"),
      });
    }
  }
  return { templates: [...templates.values()], blankIssuesEnabled };
});
