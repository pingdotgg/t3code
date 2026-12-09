import { scopeProject, type EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  NonNegativeInt,
  OrchestrationProjectShell,
  PositiveInt,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";

const BOOT_PRIMARY_SHELL_STORAGE_KEY = "t3code:boot-shell-v1";
const EMPTY_BOOT_PROJECTS: ReadonlyArray<EnvironmentProject> = Object.freeze([]);
const BootPrimaryShellSchema = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  environmentLabel: Schema.optionalKey(Schema.String),
  projects: Schema.Array(OrchestrationProjectShell),
});
const decodeBootPrimaryShellJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(BootPrimaryShellSchema),
);
const encodeBootPrimaryShellJson = Schema.encodeSync(Schema.fromJsonString(BootPrimaryShellSchema));

export interface BootPrimaryShellSeed {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly rawProjects: ReadonlyArray<OrchestrationProjectShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
}

let cachedBootPrimaryShellSeed: BootPrimaryShellSeed | null | undefined;
let lastSavedBootPrimaryShellJson: string | null | undefined;

function normalizeEnvironmentLabel(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function canUseBootPrimaryShellSeed(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.desktopBridge === "object" &&
    window.desktopBridge !== null &&
    typeof window.localStorage?.getItem === "function" &&
    !isHostedStaticApp() &&
    !isLocalEnvironmentDisabled()
  );
}

function makeBootPrimaryShellSeed(
  environmentId: EnvironmentId,
  projects: ReadonlyArray<OrchestrationProjectShell>,
  environmentLabel: string | null | undefined,
): BootPrimaryShellSeed {
  const normalizedLabel = normalizeEnvironmentLabel(environmentLabel);
  if (projects.length === 0) {
    return {
      environmentId,
      environmentLabel: normalizedLabel,
      rawProjects: [],
      projects: EMPTY_BOOT_PROJECTS,
      snapshot: null,
    };
  }
  const scopedProjects = projects.map((project) => scopeProject(environmentId, project));
  return {
    environmentId,
    environmentLabel: normalizedLabel,
    rawProjects: [...projects],
    projects: scopedProjects,
    snapshot: {
      schemaVersion: PositiveInt.make(2),
      snapshotSequence: NonNegativeInt.make(0),
      threads: [],
      archivedThreads: [],
      projects: [...projects],
    },
  };
}

export function readBootPrimaryShellSeed(): BootPrimaryShellSeed | null {
  if (!canUseBootPrimaryShellSeed()) return null;
  if (cachedBootPrimaryShellSeed !== undefined) return cachedBootPrimaryShellSeed;
  try {
    const raw = window.localStorage.getItem(BOOT_PRIMARY_SHELL_STORAGE_KEY);
    if (raw === null) {
      cachedBootPrimaryShellSeed = null;
      return null;
    }
    const decoded = decodeBootPrimaryShellJson(raw);
    if (Option.isNone(decoded)) {
      cachedBootPrimaryShellSeed = null;
      return null;
    }
    cachedBootPrimaryShellSeed = makeBootPrimaryShellSeed(
      decoded.value.environmentId,
      decoded.value.projects,
      decoded.value.environmentLabel,
    );
    lastSavedBootPrimaryShellJson = raw;
    return cachedBootPrimaryShellSeed;
  } catch {
    cachedBootPrimaryShellSeed = null;
    return null;
  }
}

export function readBootPrimaryEnvironmentId(): EnvironmentId | null {
  return readBootPrimaryShellSeed()?.environmentId ?? null;
}

export function readBootPrimaryEnvironmentLabel(): string | null {
  return readBootPrimaryShellSeed()?.environmentLabel ?? null;
}

function writeBootPrimaryShellSeed(
  environmentId: EnvironmentId,
  projects: ReadonlyArray<OrchestrationProjectShell>,
  environmentLabel?: string | null,
): void {
  if (!canUseBootPrimaryShellSeed()) return;
  try {
    const existing = readBootPrimaryShellSeed();
    const resolvedLabel =
      normalizeEnvironmentLabel(environmentLabel) ??
      (existing?.environmentId === environmentId ? existing.environmentLabel : null);
    const encoded = encodeBootPrimaryShellJson({
      version: 1,
      environmentId,
      ...(resolvedLabel === null ? {} : { environmentLabel: resolvedLabel }),
      projects: [...projects],
    });
    if (encoded === lastSavedBootPrimaryShellJson) return;
    lastSavedBootPrimaryShellJson = encoded;
    cachedBootPrimaryShellSeed = makeBootPrimaryShellSeed(environmentId, projects, resolvedLabel);
    window.localStorage.setItem(BOOT_PRIMARY_SHELL_STORAGE_KEY, encoded);
  } catch {
    // Best-effort boot acceleration cache; ignore storage quota or disabled storage errors.
  }
}

export function syncBootPrimaryEnvironmentMetadata(
  environmentId: EnvironmentId,
  environmentLabel: string | null | undefined,
): void {
  if (!canUseBootPrimaryShellSeed()) return;
  const existing = readBootPrimaryShellSeed();
  const projects = existing?.environmentId === environmentId ? existing.rawProjects : [];
  writeBootPrimaryShellSeed(environmentId, projects, environmentLabel);
}
