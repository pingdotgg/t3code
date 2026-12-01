import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const Id = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/));
const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
const SettingText = Schema.String.check(Schema.isMaxLength(256));

const FileRenderer = Schema.Struct({
  extension: Schema.String.check(Schema.isPattern(/^\.[a-z0-9][a-z0-9-]{0,23}$/)),
  renderer: Schema.Literals(["markdown", "csv", "tsv"]),
});

const settingFields = {
  id: Id,
  label: Label,
  scope: Schema.Literals(["device", "environment"]),
};

const SettingField = Schema.Union([
  Schema.Struct({ ...settingFields, kind: Schema.Literal("boolean"), default: Schema.Boolean }),
  Schema.Struct({ ...settingFields, kind: Schema.Literal("text"), default: SettingText }),
]);

const ThreadDetail = Schema.Struct({
  id: Id,
  label: Label,
  value: Schema.Literals(["projectName", "branch", "worktreePath"]),
  visibility: Schema.optionalKey(Schema.Literals(["saved", "draft", "worktree"])),
  order: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: -100, maximum: 100 }))),
});

function contributions<S extends Schema.Top>(schema: S, key: (value: S["Type"]) => string) {
  return Schema.optionalKey(
    Schema.Array(schema).check(
      Schema.isMaxLength(12),
      Schema.makeFilter(
        (values) =>
          new Set(values.map(key)).size === values.length ||
          "Plugin contributions must have unique keys.",
      ),
    ),
  );
}

export const pluginViewFields = {
  fileRenderers: contributions(FileRenderer, (renderer) => renderer.extension),
  settingsFields: contributions(SettingField, (field) => field.id),
  threadDetails: contributions(ThreadDetail, (entry) => entry.id),
};

export type PluginSettingField = typeof SettingField.Type;
export type PluginThreadDetail = typeof ThreadDetail.Type;
export type PluginFileRenderer = typeof FileRenderer.Type;

export function readPluginSetting(field: PluginSettingField, stored: string): string | boolean {
  if (field.kind === "boolean") {
    return stored === "true" ? true : stored === "false" ? false : field.default;
  }
  if (stored.startsWith(":") && stored.length <= 257) return stored.slice(1);
  return field.default;
}

export function resolvePluginFileRenderer(
  name: string,
  renderers: readonly PluginFileRenderer[],
): PluginFileRenderer["renderer"] | undefined {
  const basename = name.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  const dot = basename.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return renderers.find(({ extension }) => extension === basename.slice(dot))?.renderer;
}

export function resolvePluginThreadDetail(
  entry: PluginThreadDetail,
  context: Record<PluginThreadDetail["value"], string | null | undefined> & {
    saved: boolean;
  },
) {
  switch (entry.visibility) {
    case "draft":
      if (context.saved) return undefined;
      break;
    case "saved":
      if (!context.saved) return undefined;
      break;
    case "worktree":
      if (!context.worktreePath) return undefined;
      break;
  }
  return context[entry.value] || undefined;
}
