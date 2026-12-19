import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

const catalogUrl = Schema.makeFilter((value: string) => {
  if (value === "") return true;
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
});

export const ModelCatalogSettingsFields = {
  modelCatalogUrl: Schema.optionalKey(TrimmedString.check(catalogUrl)).pipe(
    Schema.annotateKey({
      title: "Model catalog URL",
      description:
        "Optional OpenAI-compatible models URL. Refreshes display names without changing model IDs or allowed models.",
      providerSettingsForm: {
        placeholder: "http://localhost:11434/v1/models",
        clearWhenEmpty: "omit",
      },
    }),
  ),
  modelCatalogApiKeyEnv: Schema.optionalKey(
    TrimmedString.check(Schema.isPattern(/^(?:[A-Za-z_][A-Za-z0-9_]*)?$/)),
  ).pipe(
    Schema.annotateKey({
      title: "Model catalog API key variable",
      description:
        "Optional environment variable that holds the bearer token for this catalog. T3 reads no credential files.",
      providerSettingsForm: { placeholder: "LOCAL_MODEL_TOKEN", clearWhenEmpty: "omit" },
    }),
  ),
  modelCatalogAliases: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString),
  ).pipe(Schema.annotateKey({ providerSettingsForm: { hidden: true } })),
};

export interface ModelCatalogSettings {
  readonly modelCatalogUrl?: string;
  readonly modelCatalogApiKeyEnv?: string;
  readonly modelCatalogAliases?: Readonly<Record<string, string>>;
}
