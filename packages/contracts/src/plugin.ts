import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { EditorId, EditorLaunchStyle, isBuiltInEditorId } from "./editor.ts";

const PLUGIN_API_VERSION = 1 as const;
export const PLUGIN_MANIFEST_FILENAME = "plugin.json" as const;
export const PLUGIN_MANIFEST_MAX_BYTES = 256 * 1024;
const PLUGIN_MAX_CONTRIBUTIONS_PER_PLUGIN = 32;

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const PLUGIN_PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const PLUGIN_RELATIVE_PATH_PATTERN =
  /^(?!.*(?:^|\/)\.\.?(?:\/|$))(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const PLUGIN_REMOTE_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/;
export const PLUGIN_CSP_DOMAIN_PATTERN =
  /^(?:https?|wss?):\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/i;

const BLOCKED_PLUGIN_REMOTE_SCHEMES: ReadonlySet<string> = new Set([
  "http",
  "https",
  "ws",
  "wss",
  "file",
  "javascript",
  "data",
  "blob",
  "vbscript",
  "about",
  "ftp",
]);

const PLUGIN_PERMISSION_VALUES = [
  "context:read",
  "notifications",
  "files:open",
  "threads:sendPrompt",
  "external:open",
  "storage",
] as const;

export const PluginId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(PLUGIN_ID_PATTERN),
);
export type PluginId = typeof PluginId.Type;

export const PluginPanelId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(PLUGIN_PANEL_ID_PATTERN),
);
export type PluginPanelId = typeof PluginPanelId.Type;

export const PluginRelativePath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(512),
  Schema.isPattern(PLUGIN_RELATIVE_PATH_PATTERN),
);
export type PluginRelativePath = typeof PluginRelativePath.Type;

export const PluginRelativeHtmlPath = PluginRelativePath.check(Schema.isPattern(/\.(?:html?)$/i));
export type PluginRelativeHtmlPath = typeof PluginRelativeHtmlPath.Type;

export const PluginRelativeIconPath = PluginRelativePath.check(
  Schema.isPattern(/\.(?:svg|png|jpe?g|webp|ico)$/i),
);
export type PluginRelativeIconPath = typeof PluginRelativeIconPath.Type;

export const PluginRemoteScheme = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(PLUGIN_REMOTE_SCHEME_PATTERN),
  Schema.makeFilter(
    (scheme) =>
      !BLOCKED_PLUGIN_REMOTE_SCHEMES.has(scheme.toLowerCase()) ||
      `Editor remoteScheme '${scheme}' is not allowed.`,
  ),
);
export type PluginRemoteScheme = typeof PluginRemoteScheme.Type;

export const PluginPermission = Schema.Literals(PLUGIN_PERMISSION_VALUES);
export type PluginPermission = typeof PluginPermission.Type;

export const PluginPanelLocation = Schema.Literals(["right-panel", "sidebar"]);
export type PluginPanelLocation = typeof PluginPanelLocation.Type;

export const PluginCspDomain = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isPattern(PLUGIN_CSP_DOMAIN_PATTERN),
);
export type PluginCspDomain = typeof PluginCspDomain.Type;

export const PluginCsp = Schema.Struct({
  connectDomains: Schema.optionalKey(Schema.Array(PluginCspDomain).check(Schema.isMaxLength(16))),
  resourceDomains: Schema.optionalKey(Schema.Array(PluginCspDomain).check(Schema.isMaxLength(16))),
  frameDomains: Schema.optionalKey(Schema.Array(PluginCspDomain).check(Schema.isMaxLength(16))),
  baseUriDomains: Schema.optionalKey(Schema.Array(PluginCspDomain).check(Schema.isMaxLength(16))),
});
export type PluginCsp = typeof PluginCsp.Type;

export const SAFE_PLUGIN_COMMAND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

const PluginEditorCommand = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[^\r\n\0]+$/),
);

const PluginEditorBaseFields = {
  id: EditorId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  commands: Schema.NonEmptyArray(PluginEditorCommand).check(Schema.isMaxLength(8)),
  baseArgs: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(128))).check(Schema.isMaxLength(16)),
  ),
  installNames: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMaxLength(16),
    ),
  ),
  remoteScheme: Schema.optionalKey(PluginRemoteScheme),
  jetbrainsProductCode: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(16), Schema.isPattern(/^[A-Z0-9]{1,16}$/)),
  ),
};

export const PluginEditorContribution = Schema.Struct({
  ...PluginEditorBaseFields,
  launchStyle: EditorLaunchStyle.pipe(Schema.withDecodingDefault(Effect.succeed("direct-path"))),
  icon: Schema.optionalKey(PluginRelativeIconPath),
}).check(
  Schema.makeFilter(
    (entry) =>
      !isBuiltInEditorId(entry.id) ||
      `Plugin editor id '${entry.id}' conflicts with a built-in editor.`,
  ),
);
export type PluginEditorContribution = typeof PluginEditorContribution.Type;

export const PluginPanelContribution = Schema.Struct({
  id: PluginPanelId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  location: PluginPanelLocation,
  entry: PluginRelativeHtmlPath,
  icon: Schema.optionalKey(PluginRelativeIconPath),
  description: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type PluginPanelContribution = typeof PluginPanelContribution.Type;

export const PluginManifest = Schema.Struct({
  apiVersion: Schema.Literal(PLUGIN_API_VERSION).pipe(
    Schema.withDecodingDefault(Effect.succeed(PLUGIN_API_VERSION)),
  ),
  id: PluginId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  version: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  description: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(400))),
  author: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  homepage: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(512), Schema.isPattern(/^https?:\/\/./i)),
  ),
  permissions: Schema.Array(PluginPermission)
    .check(Schema.isMaxLength(16))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  csp: Schema.optionalKey(PluginCsp),
  editors: Schema.Array(PluginEditorContribution)
    .check(Schema.isMaxLength(PLUGIN_MAX_CONTRIBUTIONS_PER_PLUGIN))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  panels: Schema.Array(PluginPanelContribution)
    .check(Schema.isMaxLength(PLUGIN_MAX_CONTRIBUTIONS_PER_PLUGIN))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
}).check(
  Schema.makeFilter((manifest) => {
    const editorIds = new Set<string>();
    for (const editor of manifest.editors) {
      if (editorIds.has(editor.id)) {
        return `Duplicate plugin editor contribution id '${editor.id}'.`;
      }
      editorIds.add(editor.id);
    }
    const panelIds = new Set<string>();
    for (const panel of manifest.panels) {
      if (panelIds.has(panel.id)) {
        return `Duplicate plugin panel contribution id '${panel.id}'.`;
      }
      panelIds.add(panel.id);
    }
    return true;
  }),
);
export type PluginManifest = typeof PluginManifest.Type;

export const PluginEditorDescriptor = Schema.Struct({
  pluginId: PluginId,
  ...PluginEditorBaseFields,
  launchStyle: EditorLaunchStyle,
  iconRelativePath: Schema.optionalKey(PluginRelativeIconPath),
});
export type PluginEditorDescriptor = typeof PluginEditorDescriptor.Type;

export const PluginPanelDescriptor = Schema.Struct({
  pluginId: PluginId,
  id: PluginPanelId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  location: PluginPanelLocation,
  entry: PluginRelativeHtmlPath,
  iconRelativePath: Schema.optionalKey(PluginRelativeIconPath),
  description: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type PluginPanelDescriptor = typeof PluginPanelDescriptor.Type;

export const PluginDescriptor = Schema.Struct({
  id: PluginId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  version: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  description: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(400))),
  author: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  homepage: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  enabled: Schema.Boolean,
  permissions: Schema.Array(PluginPermission),
  csp: Schema.optionalKey(PluginCsp),
  editors: Schema.Array(PluginEditorDescriptor),
  panels: Schema.Array(PluginPanelDescriptor),
  directoryPath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type PluginDescriptor = typeof PluginDescriptor.Type;

export const PluginDiagnosticSeverity = Schema.Literals(["error", "warning"]);
export type PluginDiagnosticSeverity = typeof PluginDiagnosticSeverity.Type;

export const PluginDiagnosticPhase = Schema.Literals([
  "discovery",
  "manifest",
  "activation",
  "conflict",
]);
export type PluginDiagnosticPhase = typeof PluginDiagnosticPhase.Type;

export const PluginDiagnostic = Schema.Struct({
  pluginId: Schema.optionalKey(PluginId),
  directoryName: Schema.optionalKey(TrimmedNonEmptyString),
  filePath: Schema.optionalKey(TrimmedNonEmptyString),
  severity: PluginDiagnosticSeverity,
  phase: PluginDiagnosticPhase,
  message: TrimmedNonEmptyString,
});
export type PluginDiagnostic = typeof PluginDiagnostic.Type;

export const ServerPluginsCatalog = Schema.Struct({
  plugins: Schema.Array(PluginDescriptor),
  pluginEditors: Schema.Array(PluginEditorDescriptor),
  diagnostics: Schema.Array(PluginDiagnostic),
  pluginsDirectoryPath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerPluginsCatalog = typeof ServerPluginsCatalog.Type;

export const ServerSetPluginEnabledInput = Schema.Struct({
  pluginId: PluginId,
  enabled: Schema.Boolean,
});
export type ServerSetPluginEnabledInput = typeof ServerSetPluginEnabledInput.Type;

export const ServerSetPluginEnabledResult = Schema.Struct({
  pluginId: PluginId,
  enabled: Schema.Boolean,
});
export type ServerSetPluginEnabledResult = typeof ServerSetPluginEnabledResult.Type;
