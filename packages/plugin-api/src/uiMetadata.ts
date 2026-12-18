import * as Schema from "effect/Schema";

import { Identifier, LocalId, PluginId } from "./identifier.ts";
import { ProviderPluginRelease } from "./release.ts";

export const UI_PLUGIN_API_VERSION = "1";

const ContributionId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*(?:\/[a-zA-Z][a-zA-Z0-9._-]*){2,}$/),
);
const orderFields = {
  localId: LocalId,
  order: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  before: Schema.optionalKey(Schema.Array(ContributionId)),
  after: Schema.optionalKey(Schema.Array(ContributionId)),
};

export const UiContributionDeclaration = Schema.Union([
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("pull-request.code-view"),
    label: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(128)),
  }),
  Schema.Struct({ ...orderFields, kind: Schema.Literals(["toolbar", "decorator"]) }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("replacement"),
    slots: Schema.Array(Schema.Literals(["controls", "toolbar"])),
  }),
  Schema.Struct({
    ...orderFields,
    kind: Schema.Literal("composer.intent.validate"),
    required: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type UiContributionDeclaration = typeof UiContributionDeclaration.Type;

export const UiPluginRelease = Schema.Struct({
  format: Schema.Literal(1),
  pluginId: PluginId,
  releaseId: Identifier,
  hostApiVersion: Identifier,
  reactVersion: Identifier,
  contributions: Schema.NonEmptyArray(UiContributionDeclaration),
  artifacts: Schema.Struct({ web: ProviderPluginRelease.fields.artifacts.fields.web }),
});
export type UiPluginRelease = typeof UiPluginRelease.Type;

export const UiPluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(Schema.Struct({ enabled: Schema.Boolean, release: UiPluginRelease })),
  selectedReplacement: Schema.optionalKey(ContributionId),
});
export type UiPluginSelection = typeof UiPluginSelection.Type;

const decodeSelection = Schema.decodeUnknownSync(UiPluginSelection);
export const uiContributionId = (pluginId: string, localId: string) => `${pluginId}/${localId}`;

export function decodeUiPluginSelection(input: unknown): UiPluginSelection {
  const selection = decodeSelection(input);
  const plugins = new Set<string>();
  for (const { release } of selection.plugins) {
    if (plugins.has(release.pluginId))
      throw new Error(`UI plugin '${release.pluginId}' has more than one selected release.`);
    plugins.add(release.pluginId);
    const localIds = new Set<string>();
    for (const contribution of release.contributions) {
      if (localIds.has(contribution.localId))
        throw new Error(
          `UI contribution '${uiContributionId(release.pluginId, contribution.localId)}' is duplicated.`,
        );
      localIds.add(contribution.localId);
      if (
        contribution.kind === "replacement" &&
        (contribution.slots.length !== 2 ||
          !contribution.slots.includes("controls") ||
          !contribution.slots.includes("toolbar"))
      ) {
        throw new Error(
          "A composer replacement must preserve the controls and toolbar slots exactly once.",
        );
      }
    }
  }
  // A replacement whose plugin is disabled, or that no release declares, must not stop the app
  // from booting: the composer falls back to its built-in layout.
  const selectedReplacement = selection.plugins.some(
    ({ enabled, release }) =>
      enabled &&
      release.contributions.some(
        (entry) =>
          entry.kind === "replacement" &&
          uiContributionId(release.pluginId, entry.localId) === selection.selectedReplacement,
      ),
  )
    ? selection.selectedReplacement
    : undefined;
  if (selectedReplacement === selection.selectedReplacement) return selection;
  const { selectedReplacement: _dropped, ...rest } = selection;
  return selectedReplacement === undefined ? rest : { ...rest, selectedReplacement };
}

export interface UiHostCompatibility {
  readonly hostApiVersion: string;
  readonly reactVersion: string;
}

export function validateUiReleaseCompatibility(
  release: UiPluginRelease,
  host: UiHostCompatibility,
): void {
  if (release.hostApiVersion !== host.hostApiVersion)
    throw new Error(`UI plugin '${release.pluginId}' requires a different UI API version.`);
  if (release.reactVersion !== host.reactVersion)
    throw new Error(`UI plugin '${release.pluginId}' requires a different React version.`);
}
