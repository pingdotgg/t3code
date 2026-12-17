import {
  PLUGIN_MANIFEST_MAX_BYTES,
  type PluginDescriptor,
  type PluginDiagnostic,
  type PluginEditorDescriptor,
  PluginId,
  PluginManifest,
  type PluginPanelDescriptor,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const decodePluginManifestExit = Schema.decodeUnknownExit(PluginManifest);
const decodePluginIdExit = Schema.decodeUnknownExit(PluginId);

export type PluginManifestValidationResult =
  | { readonly ok: true; readonly manifest: PluginManifest }
  | { readonly ok: false; readonly diagnostics: ReadonlyArray<PluginDiagnostic> };

export interface ParsePluginManifestOptions {
  readonly expectedPluginId?: string;
  readonly directoryName?: string;
  readonly filePath?: string;
  readonly maxBytes?: number;
}

export function normalizePluginRelativePathInput(rawPath: string): string {
  const trimmed = rawPath.trim();
  return trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
}

function normalizeManifestInput(raw: unknown): unknown {
  if (!Predicate.isObject(raw)) {
    return raw;
  }
  const copy: Record<string, unknown> = { ...raw };
  if (Array.isArray(copy.editors)) {
    copy.editors = copy.editors.map((entry) => {
      if (!Predicate.isObject(entry)) return entry;
      const next = { ...entry };
      if (typeof next.icon === "string") {
        next.icon = normalizePluginRelativePathInput(next.icon);
      }
      return next;
    });
  }
  if (Array.isArray(copy.panels)) {
    copy.panels = copy.panels.map((entry) => {
      if (!Predicate.isObject(entry)) return entry;
      const next = { ...entry };
      if (typeof next.entry === "string") {
        next.entry = normalizePluginRelativePathInput(next.entry);
      }
      if (typeof next.icon === "string") {
        next.icon = normalizePluginRelativePathInput(next.icon);
      }
      return next;
    });
  }
  return copy;
}

function makeManifestDiagnostic(
  message: string,
  options?: ParsePluginManifestOptions,
  pluginId?: string,
  phase: PluginDiagnostic["phase"] = "manifest",
): PluginDiagnostic {
  const parsedPluginId =
    pluginId !== undefined && Exit.isSuccess(decodePluginIdExit(pluginId)) ? pluginId : undefined;
  return {
    ...(parsedPluginId !== undefined ? { pluginId: parsedPluginId } : {}),
    ...(options?.directoryName !== undefined ? { directoryName: options.directoryName } : {}),
    ...(options?.filePath !== undefined ? { filePath: options.filePath } : {}),
    severity: "error",
    phase,
    message,
  };
}

function formatManifestCause(cause: Cause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (Schema.isSchemaError(squashed)) {
    return squashed.message.replace(/\s*\n\s*/g, " ");
  }
  if (squashed instanceof Error && squashed.message.trim().length > 0) {
    return squashed.message.trim();
  }
  return Cause.pretty(cause).replace(/\s*\n\s*/g, " ");
}

function parsePluginManifest(
  raw: unknown,
  options?: ParsePluginManifestOptions,
): PluginManifestValidationResult {
  const normalized = normalizeManifestInput(raw);
  const exit = decodePluginManifestExit(normalized);
  if (Exit.isFailure(exit)) {
    const candidateId =
      Predicate.isObject(normalized) && typeof normalized.id === "string"
        ? normalized.id.trim()
        : options?.expectedPluginId;
    return {
      ok: false,
      diagnostics: [makeManifestDiagnostic(formatManifestCause(exit.cause), options, candidateId)],
    };
  }
  const manifest = exit.value;
  if (options?.expectedPluginId !== undefined && manifest.id !== options.expectedPluginId) {
    return {
      ok: false,
      diagnostics: [
        makeManifestDiagnostic(
          `Plugin manifest id '${manifest.id}' does not match plugin directory '${options.expectedPluginId}'.`,
          options,
          manifest.id,
          "discovery",
        ),
      ],
    };
  }
  return { ok: true, manifest };
}

export function parsePluginManifestJson(
  rawJsonText: string,
  options?: ParsePluginManifestOptions,
): PluginManifestValidationResult {
  const maxBytes = options?.maxBytes ?? PLUGIN_MANIFEST_MAX_BYTES;
  const byteLength = new TextEncoder().encode(rawJsonText).byteLength;
  if (byteLength > maxBytes) {
    return {
      ok: false,
      diagnostics: [
        makeManifestDiagnostic(
          `Plugin manifest exceeds the ${maxBytes}-byte size limit (${byteLength} bytes).`,
          options,
          options?.expectedPluginId,
        ),
      ],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      diagnostics: [
        makeManifestDiagnostic(
          `Invalid plugin manifest JSON: ${detail}`,
          options,
          options?.expectedPluginId,
        ),
      ],
    };
  }
  return parsePluginManifest(parsed, options);
}

export function manifestToPluginDescriptor(
  manifest: PluginManifest,
  options: {
    readonly enabled: boolean;
    readonly directoryPath?: string;
  },
): PluginDescriptor {
  const editors: ReadonlyArray<PluginEditorDescriptor> = manifest.editors.map((editor) => ({
    pluginId: manifest.id,
    id: editor.id,
    label: editor.label,
    commands: editor.commands,
    ...(editor.baseArgs !== undefined ? { baseArgs: editor.baseArgs } : {}),
    ...(editor.installNames !== undefined ? { installNames: editor.installNames } : {}),
    launchStyle: editor.launchStyle,
    ...(editor.remoteScheme !== undefined ? { remoteScheme: editor.remoteScheme } : {}),
    ...(editor.jetbrainsProductCode !== undefined
      ? { jetbrainsProductCode: editor.jetbrainsProductCode }
      : {}),
    ...(editor.icon !== undefined ? { iconRelativePath: editor.icon } : {}),
  }));
  const panels: ReadonlyArray<PluginPanelDescriptor> = manifest.panels.map((panel) => ({
    pluginId: manifest.id,
    id: panel.id,
    title: panel.title,
    location: panel.location,
    entry: panel.entry,
    ...(panel.icon !== undefined ? { iconRelativePath: panel.icon } : {}),
    ...(panel.description !== undefined ? { description: panel.description } : {}),
  }));
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
    ...(manifest.author !== undefined ? { author: manifest.author } : {}),
    ...(manifest.homepage !== undefined ? { homepage: manifest.homepage } : {}),
    enabled: options.enabled,
    permissions: manifest.permissions,
    ...(manifest.csp !== undefined ? { csp: manifest.csp } : {}),
    editors,
    panels,
    ...(options.directoryPath !== undefined ? { directoryPath: options.directoryPath } : {}),
  };
}
