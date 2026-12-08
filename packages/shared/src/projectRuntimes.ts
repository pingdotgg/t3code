import {
  isProjectRuntimeFailureCode,
  type OrchestrationV2ProviderFailure,
  type ProjectRuntimeConfig,
  type ProjectRuntimePanel,
  type ProjectRuntimePathMapEntry,
  type ProjectRuntimeRoutes,
} from "@t3tools/contracts";
import { fileBasename, isPosixAbsolutePath } from "./path.ts";

const PROJECT_RUNTIME_PLACEHOLDERS = [
  "projectRoot",
  "cwd",
  "name",
  "hostPath",
  "runtimePath",
  "threadId",
  "runtimeId",
  "rowId",
  "rowLabel",
  "sectionId",
] as const;
export type ProjectRuntimePlaceholder = (typeof PROJECT_RUNTIME_PLACEHOLDERS)[number];

export function projectRuntimeRoutes(
  runtime: Pick<ProjectRuntimeConfig, "routes">,
): Required<ProjectRuntimeRoutes> {
  return {
    agents: runtime.routes?.agents ?? true,
    terminal: runtime.routes?.terminal ?? true,
    git: runtime.routes?.git ?? "all",
    gitWhenStopped: runtime.routes?.gitWhenStopped ?? "host",
  };
}

export function projectRuntimeExecModes(runtime: Pick<ProjectRuntimeConfig, "exec">): {
  readonly cwd: "inner" | "args";
  readonly env: "inner" | { readonly flag: string };
} {
  return { cwd: runtime.exec.cwd ?? "inner", env: runtime.exec.env ?? "inner" };
}

export type ExpandedProjectRuntimeArgs =
  | { readonly _tag: "Expanded"; readonly args: ReadonlyArray<string> }
  | { readonly _tag: "Missing"; readonly placeholders: ReadonlyArray<ProjectRuntimePlaceholder> };

const KNOWN_PLACEHOLDERS: ReadonlySet<string> = new Set(PROJECT_RUNTIME_PLACEHOLDERS);
const PLACEHOLDER_PATTERN = /\{([A-Za-z]+)\}/g;

/**
 * Replaces `{name}` placeholders inside each arg, never splitting or joining args and never using
 * a shell. `{projectRoot}` and `{hostPath}` are host paths; `{cwd}` and `{runtimePath}` are
 * runtime-side paths, so map them with `toRuntimePath` first. Other braces, such as Go templates,
 * pass through.
 */
export function expandProjectRuntimeArgs(
  args: ReadonlyArray<string>,
  values: Partial<Record<ProjectRuntimePlaceholder, string>>,
): ExpandedProjectRuntimeArgs {
  const missing = new Set<ProjectRuntimePlaceholder>();
  const expanded = args.map((arg) =>
    arg.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
      if (!KNOWN_PLACEHOLDERS.has(name)) return match;
      const value = values[name as ProjectRuntimePlaceholder];
      if (value === undefined) {
        missing.add(name as ProjectRuntimePlaceholder);
        return match;
      }
      return value;
    }),
  );
  return missing.size > 0
    ? { _tag: "Missing", placeholders: [...missing] }
    : { _tag: "Expanded", args: expanded };
}

export const projectRuntimeExecPlaceholderMessage = (
  displayName: string,
  placeholders: ReadonlyArray<ProjectRuntimePlaceholder>,
) =>
  `${displayName}: exec args can't use ${placeholders.map((name) => `{${name}}`).join(", ")}. Exec args can use only {projectRoot}, {cwd}, and {name}.`;

/** Exec args are filled per launch, when only the project and the launch's folder are known. */
export function projectRuntimeExecPlaceholderProblem(
  runtime: Pick<ProjectRuntimeConfig, "displayName" | "exec">,
): string | undefined {
  const expanded = expandProjectRuntimeArgs(
    [...runtime.exec.args, ...(runtime.exec.ttyArgs ?? [])],
    { projectRoot: "", cwd: "", name: "" },
  );
  return expanded._tag === "Missing"
    ? projectRuntimeExecPlaceholderMessage(runtime.displayName, expanded.placeholders)
    : undefined;
}

/** `cwd` is a host path; it is mapped into the runtime only when `pathMap` is given. */
export function projectRuntimePlaceholderValues(
  projectRoot: string,
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  cwd?: string,
): Partial<Record<ProjectRuntimePlaceholder, string>> {
  return {
    projectRoot,
    name: fileBasename(projectRoot),
    ...(cwd === undefined ? {} : { cwd: toRuntimePath(pathMap, cwd) }),
  };
}

/** The panel's rows differ per thread only when its command receives the thread id. */
export const panelUsesThreadId = (panel: Pick<ProjectRuntimePanel, "args">) =>
  panel.args.some((arg) => arg.includes("{threadId}"));

const trimTrailingSlashes = (path: string) => {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.length === 0 && path.startsWith("/") ? "" : trimmed;
};

const isWithinPrefix = (path: string, prefix: string) =>
  path === prefix || path.startsWith(`${prefix}/`);

function rewriteByLongestPrefix(
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  path: string,
  from: "hostPath" | "runtimePath",
  to: "hostPath" | "runtimePath",
): string {
  let best: { readonly from: string; readonly to: string } | undefined;
  for (const entry of pathMap ?? []) {
    const prefix = trimTrailingSlashes(entry[from]);
    if (isWithinPrefix(path, prefix) && (best === undefined || prefix.length > best.from.length)) {
      best = { from: prefix, to: trimTrailingSlashes(entry[to]) };
    }
  }
  if (best === undefined) return path;
  return `${best.to}${path.slice(best.from.length)}` || "/";
}

// Runtime ids can come from t3.json, so an id like "__proto__" must not reach Object.prototype.
export function projectRuntimeById<T>(
  runtimes: Readonly<Record<string, T>> | undefined,
  runtimeId: string,
): T | undefined {
  return runtimes !== undefined && Object.hasOwn(runtimes, runtimeId)
    ? runtimes[runtimeId]
    : undefined;
}

export function toRuntimePath(
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  hostPath: string,
): string {
  return rewriteByLongestPrefix(pathMap, hostPath, "hostPath", "runtimePath");
}

export function pathMapCovers(
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  hostPath: string,
): boolean {
  return (pathMap ?? []).some((entry) =>
    isWithinPrefix(hostPath, trimTrailingSlashes(entry.hostPath)),
  );
}

export function toHostPath(
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  runtimePath: string,
): string {
  return rewriteByLongestPrefix(pathMap, runtimePath, "runtimePath", "hostPath");
}

export function projectRuntimePathMapProblems(
  displayName: string,
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
): ReadonlyArray<string> {
  const entries = pathMap ?? [];
  const problems: string[] = [];
  for (const entry of entries) {
    for (const [side, value] of [
      ["host", entry.hostPath],
      ["runtime", entry.runtimePath],
    ] as const) {
      if (!isPosixAbsolutePath(value)) {
        problems.push(
          `${displayName}: path map ${side} path "${value}" must be an absolute POSIX path such as /home/me/work. Fix the path or remove the entry.`,
        );
      }
    }
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i]!.hostPath;
      const b = entries[j]!.hostPath;
      const trimmedA = trimTrailingSlashes(a);
      const trimmedB = trimTrailingSlashes(b);
      if (isWithinPrefix(trimmedA, trimmedB) || isWithinPrefix(trimmedB, trimmedA)) {
        problems.push(
          `${displayName}: path map host paths "${a}" and "${b}" overlap. Each host folder can appear in one entry only; remove or merge one of them.`,
        );
      }
    }
  }
  return problems;
}

export const isProjectRuntimeRetryableFailure = (
  failure: Pick<OrchestrationV2ProviderFailure, "code"> | null,
): boolean => isProjectRuntimeFailureCode(failure?.code);
