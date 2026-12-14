import type { SkillAction } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  skillFailureMessage,
  type ManagedSkill,
  type SkillMutation,
  type SkillSnapshot,
  type SkillSource,
  type SkillUpdatePolicy,
  type SkillTarget,
  type SkillJob,
} from "@t3tools/contracts";
import type { UiTranslator } from "./uiLocale.ts";

export const skillPolicies: Record<SkillUpdatePolicy, string> = {
  automatic: "Automatic updates",
  notify: "Manual updates",
  manual: "No updates",
  pinned: "No updates",
};
export const skillFilters = {
  all: "All skills",
  managed: "Managed",
  unmanaged: "Unmanaged",
  updates: "Updates",
  attention: "Needs attention",
} as const;
export type SkillFilter = keyof typeof skillFilters;
export function skillLocationName(targets: ReadonlyArray<SkillTarget>, t: UiTranslator) {
  return [
    ...new Set(
      targets.map((target) =>
        target.id === "directory:shared" ? t("Shared skills") : target.label,
      ),
    ),
  ].join(", ");
}
export function skillSourceName(source: Pick<SkillSource, "id" | "label">, t: UiTranslator) {
  return (source.id === "local" && source.label === "Local import") ||
    (source.id === "meituan" && source.label === "Meituan Skills")
    ? t(source.label)
    : source.label;
}
export function skillSourceFailure(data: SkillSnapshot) {
  if (!data.lastFailure || !data.lastFailureReason) return;
  return data.sources.find(
    (source) =>
      source.health?.reason === data.lastFailureReason &&
      source.health?.detail === (data.lastFailureDiagnostics || data.lastFailure),
  );
}
function skillAttention(skill: ManagedSkill) {
  return (
    skill.status === "failed" ||
    Boolean(skill.failureReason) ||
    (Boolean(skill.snapshotOnly) && (skill.policy === "automatic" || skill.policy === "notify")) ||
    skill.bindings.some((target) => target.status === "conflict")
  );
}
export function skillStatus(skill: ManagedSkill) {
  if (skill.failureReason === "select-skill" && skill.choices?.length)
    return "Choose skills to install";
  if (skill.status === "fetching") return "Downloading package";
  if (skill.status === "removing") return "Removing";
  if (skill.status === "pending") return "Waiting for idle agents";
  if (skillAttention(skill)) return "Needs attention";
  if (skill.availableDigest)
    return skill.cancelledDigest === skill.availableDigest ? "Update paused" : "Update available";
  return skill.bindings.length ? "Files ready" : "Saved to library";
}
export function skillFailure(skill: ManagedSkill) {
  if (skill.failureReason === "select-skill" && skill.choices?.length) return null;
  return skill.failureReason ? skillFailureMessage(skill.failureReason) : skill.failure;
}
export function skillConfigurationJob(skill: ManagedSkill, jobs: ReadonlyArray<SkillJob> = []) {
  const job = jobs.findLast((job) => job.input.type === "configure" && job.input.id === skill.id);
  return job?.status === "failed" && (!skill.failureReason || job.reason !== skill.failureReason)
    ? undefined
    : job;
}
function skillConfigurationMatches(skill: ManagedSkill, job: SkillJob) {
  const change = job.input.type === "configure" ? job.input.locationChange : undefined;
  if (!change) return skill.bindings.every((binding) => binding.status === "linked");
  return change.directories.every((directory) =>
    change.mode === "remove"
      ? !skill.bindings.some((binding) => binding.directory === directory)
      : skill.bindings.some(
          (binding) =>
            binding.directory === directory &&
            (skill.activeDigest === null || binding.status === "linked"),
        ),
  );
}
export function skillConfigurationFeedback(data: Pick<SkillSnapshot, "skills" | "jobs">) {
  const configurations = data.skills.map((skill) => ({
    skill,
    job: skillConfigurationJob(skill, data.jobs),
  }));
  if (configurations.some(({ job }) => job?.status === "failed"))
    return {
      status: "failed" as const,
      message: "Some usage locations could not be updated. Review recent operations.",
    };
  if (
    configurations.some(
      ({ job }) =>
        job?.status === "queued" || job?.status === "running" || job?.status === "waiting",
    )
  )
    return { status: "pending" as const, message: "Updating usage locations..." };
  if (
    configurations.some(
      ({ skill, job }) => job?.status === "completed" && skillConfigurationMatches(skill, job),
    )
  )
    return {
      status: "completed" as const,
      message:
        "Usage locations updated. Running agents may need a new session or reload to use the changes.",
    };
  return null;
}
export function skillRows(
  data: SkillSnapshot,
  search = "",
  filter: SkillFilter = "all",
  showExternal = false,
  sourceId: string | null = null,
  locationDirectory: string | null = null,
) {
  const locations = new Map(
    skillTargetGroups(data.targets).map(({ directory, targets, enabled }) => [
      directory,
      { directory, targets, available: enabled, count: 0 },
    ]),
  );
  const targetDirectories = new Map(data.targets.map((target) => [target.id, target.directory]));
  for (const skill of data.skills) {
    for (const binding of skill.bindings) {
      if (!locations.has(binding.directory)) {
        locations.set(binding.directory, {
          directory: binding.directory,
          targets: [binding],
          available: false,
          count: 0,
        });
      }
    }
  }
  const locationFilter =
    locationDirectory !== null && locations.has(locationDirectory) ? locationDirectory : null;
  const managed = data.skills.map((skill) => ({
    kind: "managed" as const,
    key: skill.id,
    name: skill.name,
    skill,
  }));
  const discovered = data.discovered
    .filter((skill) => showExternal || !skill.external)
    .map((skill) => ({
      kind: "discovered" as const,
      key: skill.identity ?? skill.path,
      name: skill.name,
      skill,
    }));
  const rows = [...managed, ...discovered];
  const rowSource = (row: (typeof rows)[number]) =>
    row.kind === "managed" ? row.skill.sourceId : (row.skill.origin?.sourceId ?? "");
  const rowDirectories = (row: (typeof rows)[number]) =>
    row.kind === "managed"
      ? row.skill.bindings.map((binding) => binding.directory)
      : (row.skill.targetIds?.map((id) => targetDirectories.get(id)) ?? []);
  const sourceCounts: Record<string, number> = Object.create(null);
  for (const row of rows) {
    const source = rowSource(row);
    sourceCounts[source] = (sourceCounts[source] ?? 0) + 1;
    for (const directory of new Set(rowDirectories(row))) {
      const location = directory === undefined ? undefined : locations.get(directory);
      if (location) location.count += 1;
    }
  }
  const counts = {
    all: rows.length,
    managed: managed.length,
    unmanaged: discovered.filter((row) => !row.skill.external).length,
    updates: managed.filter((row) => row.skill.availableDigest !== null).length,
    attention: managed.filter((row) => skillAttention(row.skill)).length,
  };
  const needle = search.trim().toLocaleLowerCase();
  return {
    counts,
    sourceCounts,
    locationFilter,
    locations: [...locations.values()],
    hiddenExternal: showExternal ? 0 : data.discovered.filter((skill) => skill.external).length,
    rows: rows
      .filter((row) => {
        if (locationFilter !== null && !rowDirectories(row).includes(locationFilter)) return false;
        const words =
          row.kind === "managed"
            ? [
                row.skill.name,
                row.skill.description,
                row.skill.sourceLabel,
                row.skill.locator,
                ...row.skill.bindings.flatMap((target) => [target.label, target.directory]),
              ]
            : [
                row.skill.name,
                row.skill.description,
                row.skill.path,
                row.skill.provider,
                row.skill.origin?.locator,
                ...(row.skill.providers ?? []),
                ...(row.skill.paths ?? []),
              ];
        return (
          words.join(" ").toLocaleLowerCase().includes(needle) &&
          (sourceId === null || rowSource(row) === sourceId) &&
          (filter === "all" ||
            (filter === "unmanaged"
              ? row.kind === "discovered" && !row.skill.external
              : row.kind === "managed" &&
                (filter === "managed" ||
                  (filter === "updates"
                    ? row.skill.availableDigest !== null
                    : skillAttention(row.skill)))))
        );
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key)),
  };
}

export function skillDefaultTargetIds(
  targets: ReadonlyArray<SkillTarget>,
  _originalIds: ReadonlyArray<string> = [],
) {
  return targets.filter((target) => target.enabled !== false).map((target) => target.id);
}

export function skillUnlinkedManagedSkills(skills: ReadonlyArray<ManagedSkill>, directory: string) {
  return skills.filter(
    (skill) =>
      skill.activeDigest !== null &&
      skill.status !== "fetching" &&
      skill.status !== "removing" &&
      !skill.bindings.some((binding) => binding.directory === directory),
  );
}

export function skillFollowsAllLocations(skill: Pick<ManagedSkill, "bindingScope">): boolean {
  return skill.bindingScope === "all";
}

export function skillBindingTargetIds(
  targets: ReadonlyArray<SkillTarget>,
  bindings: ReadonlyArray<Pick<SkillTarget, "directory">>,
) {
  return targets
    .filter(
      (target) =>
        target.enabled !== false &&
        bindings.some((binding) => binding.directory === target.directory),
    )
    .map((target) => target.id);
}

export function skillTargetGroups(targets: ReadonlyArray<SkillTarget>) {
  const groups = new Map<string, { directory: string; targets: SkillTarget[] }>();
  for (const target of targets) {
    const group = groups.get(target.directory);
    if (group) group.targets.push(target);
    else groups.set(target.directory, { directory: target.directory, targets: [target] });
  }
  return [...groups.values()].map((group) => ({
    ...group,
    enabled: group.targets.every((target) => target.enabled !== false),
    hasSkills: group.targets.some((target) => target.hasSkills),
    shared: group.targets.some((target) => target.id === "directory:shared"),
  }));
}

export function skillBatchBindingOperations(
  skills: ReadonlyArray<ManagedSkill>,
  targets: ReadonlyArray<SkillTarget>,
  selected: ReadonlyArray<string>,
  mode: "add" | "remove",
  incrementalLocationChanges = false,
): SkillAction[] | null {
  const locations = skillTargetGroups(targets).filter(
    (group) => group.enabled && group.targets.some((target) => selected.includes(target.id)),
  );
  const directories = locations.map((group) => group.directory);
  const operations: SkillAction[] = [];
  for (const skill of skills) {
    const bindings = skill.bindings;
    const changes = locations.some((group) =>
      mode === "add"
        ? !bindings.some((binding) => binding.directory === group.directory)
        : bindings.some((binding) => binding.directory === group.directory),
    );
    if (!changes) continue;
    if (incrementalLocationChanges) {
      operations.push({ type: "configure", id: skill.id, locationChange: { mode, directories } });
      continue;
    }
    const retained = bindings.filter(
      (binding) =>
        mode === "add" || !locations.some((group) => group.directory === binding.directory),
    );
    const targetIds: string[] = [];
    for (const binding of retained) {
      const resolved = skillBindingTargetIds(targets, [binding]);
      if (!resolved.length) return null;
      targetIds.push(...resolved);
    }
    if (mode === "add")
      targetIds.push(...locations.flatMap((group) => group.targets.map((target) => target.id)));
    operations.push({
      type: "configure",
      id: skill.id,
      policy: skill.policy,
      targetIds: [...new Set(targetIds)],
    });
  }
  return operations;
}

export function skillGroups(rows: ReturnType<typeof skillRows>["rows"]) {
  const groups = new Map<string, { key: string; name: string; rows: typeof rows }>();
  for (const row of rows) {
    const origin = row.kind === "managed" ? row.skill : row.skill.origin;
    const externalRoot =
      row.kind === "discovered" && row.skill.external
        ? row.skill.path
            .replaceAll("\\", "/")
            .match(/^(.*\/(?:plugins\/cache\/[^/]+\/[^/]+\/[^/]+|\.system))\//)?.[1]
        : undefined;
    const key = origin
      ? JSON.stringify([origin.sourceId, origin.locator])
      : (externalRoot ?? row.key);
    const locator = origin?.locator ?? externalRoot ?? row.name;
    const label =
      externalRoot && !externalRoot.endsWith("/.system")
        ? (externalRoot.split("/").at(-2) ?? locator)
        : locator;
    const name =
      label
        .replace(/\/$/, "")
        .split(/[/\\]/)
        .at(-1)
        ?.replace(/\.git$/, "") || row.name;
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { key, name, rows: [row] });
  }
  return [...groups.values()];
}

export function skillSelection(skill: ManagedSkill, choices: ReadonlyArray<string>): SkillMutation {
  return {
    type: "batch",
    operations: [...new Set(choices)].map((choice, index) =>
      index === 0
        ? { type: "select", id: skill.id, skill: choice }
        : {
            type: "install",
            sourceId: skill.sourceId,
            locator: skill.locator,
            skill: choice,
            targetIds: skill.bindings.map((target) => target.id),
            policy: skill.policy,
          },
    ),
  };
}
export function skillCanCheckUpdates(
  skill: Pick<ManagedSkill, "sourceId" | "snapshotOnly">,
  sources: ReadonlyArray<Pick<SkillSource, "id" | "enabled">>,
): boolean {
  return (
    !skill.snapshotOnly && sources.some((source) => source.id === skill.sourceId && source.enabled)
  );
}
export function skillNextCheck(skill: ManagedSkill) {
  if (
    skill.policy === "manual" ||
    skill.policy === "pinned" ||
    skill.snapshotOnly ||
    !skill.activeDigest
  )
    return null;
  const previous = Math.max(
    Date.parse(skill.checkedAt ?? "") || 0,
    Date.parse(skill.lastAttemptAt ?? "") || 0,
  );
  return previous ? DateTime.formatIso(DateTime.makeUnsafe(previous + 86400000)) : null;
}

export interface ParsedSkillInstallInput {
  readonly sourceId?: string;
  readonly locator: string;
  readonly skill: string;
  readonly matchedCommand: boolean;
}

const skillCliRunners = new Set(["npx", "pnpx", "bunx"]);
const skillCliYesFlags = new Set(["-y", "--yes"]);
const skillOwnerRepoPattern = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+(?:@[^\s]+)?$/;

function skillInputTokens(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const char of raw) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
      started = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

function skillInstallSourceId(sources: ReadonlyArray<SkillSource>, kind: SkillSource["kind"]) {
  return sources.find((source) => source.enabled && source.kind === kind)?.id;
}

function parsedSkillInstall(
  sources: ReadonlyArray<SkillSource>,
  kind: SkillSource["kind"],
  locator: string,
  skill: string,
  matchedCommand: boolean,
): ParsedSkillInstallInput {
  const sourceId = skillInstallSourceId(sources, kind);
  return {
    ...(sourceId === undefined ? {} : { sourceId }),
    locator,
    skill,
    matchedCommand,
  };
}

function skillsCliArgs(tokens: ReadonlyArray<string>): ReadonlyArray<string> | null {
  let index = 0;
  const runner = tokens[index];
  if (runner !== undefined && skillCliRunners.has(runner)) {
    index += 1;
    while (index < tokens.length) {
      const flag = tokens[index];
      if (flag === undefined || !skillCliYesFlags.has(flag)) break;
      index += 1;
    }
    const packageName = tokens[index];
    if (packageName === undefined || !/^skills(?:@\S+)?$/.test(packageName)) return null;
    index += 1;
  } else if (runner === "skills") {
    index = 1;
  } else {
    return null;
  }
  if (tokens[index] !== "add") return null;
  return tokens.slice(index + 1);
}

const skillsValueFlags = new Set(["--agent", "-a", "--registry", "--target-dir"]);

function parseSkillsCliArgs(
  args: ReadonlyArray<string>,
): { locator: string; skill: string } | null {
  let locator: string | undefined;
  let skill = "";
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--skill" || arg === "-s") {
      const value = args[index + 1];
      if (value !== undefined) {
        skill = value;
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("--skill=")) {
      skill = arg.slice("--skill=".length);
      continue;
    }
    if (arg.startsWith("-s=")) {
      skill = arg.slice("-s=".length);
      continue;
    }
    if (skillsValueFlags.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (locator === undefined) locator = arg;
  }
  if (locator === undefined) return null;
  return { locator, skill: skill === "*" ? "" : skill };
}

function mtskillsCliArgs(tokens: ReadonlyArray<string>): ReadonlyArray<string> | null {
  let index = 0;
  const runner = tokens[index];
  if (runner !== undefined && skillCliRunners.has(runner)) {
    index += 1;
    while (index < tokens.length) {
      const flag = tokens[index];
      if (flag === undefined || !skillCliYesFlags.has(flag)) break;
      index += 1;
    }
    const packageName = tokens[index];
    if (packageName === undefined || !/^@mtfe\/mtskills(?:@\S+)?$/.test(packageName)) return null;
    index += 1;
  } else if (runner === "mtskills") {
    index = 1;
  } else {
    return null;
  }
  const subcommand = tokens[index];
  if (subcommand !== "i" && subcommand !== "install") return null;
  return tokens.slice(index + 1);
}

function parseMtskillsCliArgs(
  args: ReadonlyArray<string>,
): { locator: string; skill: string } | null {
  let name: string | undefined;
  let id: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg.startsWith("--id=")) {
      id = arg.slice("--id=".length);
      continue;
    }
    if (arg === "--id") {
      const value = args[index + 1];
      if (value !== undefined) {
        id = value;
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("--target-dir=")) continue;
    if (arg === "--target-dir") {
      index += 1;
      continue;
    }
    if (skillCliYesFlags.has(arg) || arg === "--sync-agents") continue;
    if (arg.startsWith("-")) continue;
    if (name === undefined) name = arg;
  }
  if (id !== undefined && /^\d+$/.test(id)) return { locator: "mt", skill: id };
  if (name !== undefined && name !== "" && name !== "mt") return { locator: name, skill: "" };
  return null;
}

function isSkillGitInput(value: string): boolean {
  if (skillOwnerRepoPattern.test(value)) {
    const owner = value.slice(0, value.indexOf("/"));
    return !owner.startsWith(".") && !owner.startsWith("~");
  }
  return (
    /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/?$/.test(value) ||
    /^https:\/\/\S+\.git$/.test(value) ||
    /^git@github\.com:[^/\s]+\/[^/\s]+\.git$/.test(value)
  );
}

function isSkillLocalPath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("~/");
}

export function parseSkillInstallInput(
  raw: string,
  sources: ReadonlyArray<SkillSource>,
): ParsedSkillInstallInput | null {
  const text = raw
    .trim()
    .replace(/^\$\s+/, "")
    .trim();
  if (!text) return null;
  const tokens = skillInputTokens(text);
  const first = tokens[0];
  if (first === undefined) return null;

  const skillsArgs = skillsCliArgs(tokens);
  if (skillsArgs !== null) {
    const parsed = parseSkillsCliArgs(skillsArgs);
    return parsed === null
      ? null
      : parsedSkillInstall(sources, "skills", parsed.locator, parsed.skill, true);
  }

  const mtskillsArgs = mtskillsCliArgs(tokens);
  if (mtskillsArgs !== null) {
    const parsed = parseMtskillsCliArgs(mtskillsArgs);
    return parsed === null
      ? null
      : parsedSkillInstall(sources, "mtskills", parsed.locator, parsed.skill, true);
  }

  if (tokens.length !== 1) return null;
  if (isSkillGitInput(first)) return parsedSkillInstall(sources, "skills", first, "", false);
  if (isSkillLocalPath(first)) return parsedSkillInstall(sources, "local", first, "", false);
  return null;
}

export const skillJobNames: Record<SkillAction["type"], string> = {
  copy: "Copy skill",
  edit: "Edit skill files",
  install: "Install",
  adopt: "Adopt",
  check: "Check updates",
  update: "Apply update",
  rollback: "Restore and pin",
  remove: "Uninstall",
  unmanage: "Stop managing",
  resolve: "Resolve local changes",
  select: "Choose a skill",
  origin: "Connect update source",
  policy: "Change policy",
  configure: "Configure locations",
  cancel: "Cancel pending update",
  refresh: "Refresh discoveries",
  "source.check": "Check availability",
  "source.prepare": "Prepare installer",
  "source.save": "Save source",
  "source.remove": "Remove source",
  "target.save": "Save location",
  "target.remove": "Remove location",
  "target.configure": "Configure location",
};
