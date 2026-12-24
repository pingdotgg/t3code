import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  KeybindingRule,
  type KeybindingCommand,
  MAX_SCRIPT_ID_LENGTH,
  type ResolvedKeybindingsConfig,
  SCRIPT_RUN_COMMAND_PATTERN,
} from "@t3tools/contracts/keybindings";
import type { ProjectScript, ProjectScriptIcon } from "@t3tools/contracts/project";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { T3ProjectFileScript } from "@t3tools/contracts/t3ProjectFile";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { translatableError } from "./errors/translatable.ts";
import type { EnvironmentProject } from "./state/models.ts";
import { type AtomCommandResult, mapAtomCommandResult } from "./state/runtime.ts";

const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);
const decodeKeybindingRule = Schema.decodeUnknownOption(KeybindingRule);

export const PROJECT_ACTION_ICONS: ReadonlyArray<{
  readonly id: ProjectScriptIcon;
  readonly label: string | Msg;
}> = [
  { id: "play", label: msg({ context: "icon name, play symbol" })`Play` },
  { id: "test", label: msg("Test") },
  { id: "lint", label: msg("Lint") },
  { id: "configure", label: msg("Configure") },
  { id: "build", label: msg("Build") },
  { id: "debug", label: msg("Debug") },
];

export interface ProjectActionInput {
  readonly name: string;
  readonly command: string;
  readonly icon: ProjectScriptIcon;
  readonly runOnWorktreeCreate: boolean;
  readonly waitForSetup: boolean;
  readonly runOnSettle: boolean;
  readonly stopOnSettle?: boolean;
  /** Omit to preserve the current shortcut when the form did not edit it. */
  readonly keybinding?: string | null;
  readonly previewUrl: string | null;
  readonly autoOpenPreview: boolean;
}

export const EMPTY_PROJECT_ACTION_INPUT: ProjectActionInput = {
  name: "",
  command: "",
  icon: "play",
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  stopOnSettle: false,
  keybinding: null,
  previewUrl: null,
  autoOpenPreview: false,
};

/** A saved action as its form shows it, without its shortcut. */
export function projectActionInput(script: ProjectScript): ProjectActionInput {
  return {
    name: script.name,
    command: script.command,
    icon: script.icon,
    runOnWorktreeCreate: script.runOnWorktreeCreate,
    waitForSetup: script.runOnWorktreeCreate && script.async === false,
    runOnSettle: script.runOnSettle ?? false,
    stopOnSettle: script.stopOnSettle ?? false,
    previewUrl: script.previewUrl ?? null,
    autoOpenPreview: script.autoOpenPreview ?? false,
  };
}

/** The form's values as they are saved, or what is missing. */
export function completeProjectAction(
  input: ProjectActionInput,
  resolve: M = mSource,
): { readonly input: ProjectActionInput } | { readonly error: string } {
  const name = input.name.trim();
  const command = input.command.trim();
  const previewUrl = input.previewUrl?.trim() || null;
  if (name === "") return { error: resolve(msg("Name is required.")) };
  if (command === "") return { error: resolve(msg("Command is required.")) };
  return {
    input: {
      ...input,
      name,
      command,
      waitForSetup: input.runOnWorktreeCreate && input.waitForSetup,
      previewUrl,
      autoOpenPreview: previewUrl !== null && input.autoOpenPreview,
    },
  };
}

export function projectActionFromFile(script: T3ProjectFileScript): ProjectActionInput {
  return {
    name: script.name,
    command: script.command,
    icon: script.icon ?? "play",
    runOnWorktreeCreate: script.runOnWorktreeCreate ?? false,
    waitForSetup: script.runOnWorktreeCreate === true && script.async === false,
    runOnSettle: script.runOnSettle ?? false,
    stopOnSettle: script.stopOnSettle ?? false,
    keybinding: null,
    previewUrl: script.previewUrl ?? null,
    autoOpenPreview: script.previewUrl ? (script.autoOpenPreview ?? false) : false,
  };
}

/** The `t3.json` actions a project doesn't have yet, by command or name. */
export function importableProjectActions(
  fileScripts: ReadonlyArray<T3ProjectFileScript>,
  scripts: ReadonlyArray<ProjectScript>,
): ReadonlyArray<T3ProjectFileScript> {
  return fileScripts.filter(
    (fileScript) =>
      !scripts.some(
        (script) =>
          script.command === fileScript.command ||
          script.name.toLowerCase() === fileScript.name.toLowerCase(),
      ),
  );
}

export function buildProjectScript(id: string, input: ProjectActionInput): ProjectScript {
  return {
    id,
    name: input.name,
    command: input.command,
    icon: input.icon,
    runOnWorktreeCreate: input.runOnWorktreeCreate,
    ...(input.runOnWorktreeCreate && input.waitForSetup ? { async: false } : {}),
    ...(input.runOnSettle ? { runOnSettle: true } : {}),
    ...(input.stopOnSettle ? { stopOnSettle: true } : {}),
    ...(input.previewUrl === null
      ? {}
      : {
          previewUrl: input.previewUrl,
          autoOpenPreview: input.autoOpenPreview,
        }),
  };
}

export function releaseClaimedRoles(
  script: ProjectScript,
  saved: Pick<ProjectActionInput, "runOnWorktreeCreate" | "runOnSettle">,
): ProjectScript {
  const releaseSetup = saved.runOnWorktreeCreate && script.runOnWorktreeCreate;
  const releaseSettle = saved.runOnSettle && script.runOnSettle === true;
  if (!releaseSetup && !releaseSettle) return script;
  return {
    ...script,
    ...(releaseSetup ? { runOnWorktreeCreate: false } : {}),
    ...(releaseSettle ? { runOnSettle: false } : {}),
  };
}

function normalizeScriptId(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0) {
    return "script";
  }
  if (cleaned.length <= MAX_SCRIPT_ID_LENGTH) {
    return cleaned;
  }
  return cleaned.slice(0, MAX_SCRIPT_ID_LENGTH).replace(/-+$/g, "") || "script";
}

export function nextProjectScriptId(name: string, existingIds: Iterable<string>): string {
  const taken = new Set(Array.from(existingIds));
  const baseId = normalizeScriptId(name);
  if (!taken.has(baseId)) return baseId;

  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${baseId.slice(0, MAX_SCRIPT_ID_LENGTH - String(suffix).length - 1)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function commandForProjectScript(scriptId: string): KeybindingCommand | null {
  const command = `script.${scriptId}.run`;
  return isScriptRunCommand(command) ? command : null;
}

export function decodeProjectScriptKeybindingRule(input: {
  readonly keybinding: string | null | undefined;
  readonly command: KeybindingCommand | null;
}): KeybindingRule | null {
  const key = input.keybinding?.trim() ?? "";
  if (key === "") return null;
  const decoded =
    input.command === null ? null : decodeKeybindingRule({ key, command: input.command });
  if (decoded === null || decoded._tag === "None") {
    throw translatableError(msg("Invalid keybinding."));
  }
  return decoded.value;
}

export function keybindingValueForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand | null,
): string | null {
  if (command === null) return null;
  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const binding = keybindings[index];
    if (!binding || binding.command !== command || binding.whenAst) continue;

    const parts: string[] = [];
    if (binding.shortcut.modKey) parts.push("mod");
    if (binding.shortcut.ctrlKey) parts.push("ctrl");
    if (binding.shortcut.metaKey) parts.push("meta");
    if (binding.shortcut.altKey) parts.push("alt");
    if (binding.shortcut.shiftKey) parts.push("shift");
    const keyToken =
      binding.shortcut.key === " "
        ? "space"
        : binding.shortcut.key === "escape"
          ? "esc"
          : binding.shortcut.key;
    parts.push(keyToken);
    return parts.join("+");
  }
  return null;
}

/** One place actions are saved: a checkout, or without `project` its environment's defaults. */
export interface ProjectActionTarget {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly project?: { readonly id: ProjectId; readonly scripts: readonly ProjectScript[] };
}

const targetScripts = ({ settings, project }: Pick<ProjectActionTarget, "settings" | "project">) =>
  project ? resolveProjectScripts(settings, project) : settings.defaultProjectScripts;

export interface ProjectActionRow {
  /** Names the action and the checkouts that have it. */
  readonly key: string;
  readonly script: ProjectScript;
  readonly targets: ReadonlyArray<ProjectActionTarget>;
  /** Whether every target has this action, exactly like this. */
  readonly everywhere: boolean;
}

const targetKey = ({ environmentId, project }: ProjectActionTarget) =>
  `${environmentId}:${project?.id ?? ""}`;

/**
 * The action a row's key named when it was opened, in the checkouts that still have it. They stay
 * together after a save that reached only some of them, when the list shows them as two rows.
 */
export function findProjectActionRow(
  targets: ReadonlyArray<ProjectActionTarget>,
  key: string,
): ProjectActionRow | null {
  const [id, ...keys] = JSON.parse(key) as ReadonlyArray<string>;
  const having = targets.filter(
    (target) =>
      keys.includes(targetKey(target)) && targetScripts(target).some((script) => script.id === id),
  );
  const script = having[0] && targetScripts(having[0]).find((entry) => entry.id === id);
  if (script === undefined) return null;
  return { key, script, targets: having, everywhere: having.length === targets.length };
}

/** The checkouts `row` was opened for, with the settings `targets` hold for them now. */
export const projectActionRowTargets = (
  targets: ReadonlyArray<ProjectActionTarget>,
  row: ProjectActionRow,
): ReadonlyArray<ProjectActionTarget> => {
  const keys = new Set(row.targets.map(targetKey));
  return targets.filter((target) => keys.has(targetKey(target)));
};

/** Each action of several checkouts once, with the checkouts it is in. */
export function projectActionRows(
  targets: ReadonlyArray<ProjectActionTarget>,
): ReadonlyArray<ProjectActionRow> {
  const rows = new Map<string, { script: ProjectScript; targets: ProjectActionTarget[] }>();
  for (const target of targets) {
    for (const script of targetScripts(target)) {
      const content = JSON.stringify([
        script.id,
        buildProjectScript(script.id, projectActionInput(script)),
      ]);
      const row = rows.get(content);
      if (row) row.targets.push(target);
      else rows.set(content, { script, targets: [target] });
    }
  }
  return [...rows.values()].map(({ script, targets: having }) => ({
    key: JSON.stringify([script.id, ...having.map(targetKey)]),
    script,
    targets: having,
    everywhere: having.length === targets.length,
  }));
}

/** When an action runs on its own, for the line under its name; null when only by hand. */
export function projectActionTiming(script: ProjectScript, resolve: M = mSource): string | null {
  if (script.runOnWorktreeCreate) return resolve(msg("Runs when a worktree is created"));
  return script.runOnSettle ? resolve(msg("Runs when a thread settles")) : null;
}

type Result<A> = Promise<AtomCommandResult<A, unknown>>;

/** The commands a client saves actions with. */
export interface ProjectActionCommands {
  /** Saves in line with every other settings change; `previous` is what `patchFor` planned from. */
  readonly save: (
    environmentId: EnvironmentId,
    patchFor: (latest: ServerSettings) => ServerSettingsPatch,
  ) => Result<{ readonly settings: ServerSettings; readonly previous: ServerSettings }>;
  readonly upsertKeybinding: (
    environmentId: EnvironmentId,
    rule: KeybindingRule & { readonly replace?: KeybindingRule },
  ) => Result<unknown>;
  readonly removeKeybinding: (
    environmentId: EnvironmentId,
    rule: KeybindingRule,
  ) => Result<unknown>;
}

interface WriteInput {
  readonly targets: ReadonlyArray<ProjectActionTarget>;
  /** Every project this client knows, whose actions can share a shortcut with this one. */
  readonly projects: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "id" | "scripts">>;
  readonly commands: ProjectActionCommands;
}

/**
 * Saves `transform`'s actions to each target, one at a time, stopping at the first failure. Null
 * drops a project's own actions, so it follows its environment's again. The shortcut of an action
 * that is gone from every project on its environment goes too.
 */
export async function writeProjectActions({
  targets,
  projects,
  commands,
  transform,
  scriptId,
  removedIds = [],
  keybinding,
  onSettingsSaved,
}: WriteInput & {
  readonly transform: (current: readonly ProjectScript[]) => readonly ProjectScript[] | null;
  readonly scriptId?: string | undefined;
  /** Actions an earlier try removed, whose shortcuts may still have to go. */
  readonly removedIds?: ReadonlyArray<string> | undefined;
  readonly keybinding?: string | null | undefined;
  readonly onSettingsSaved?: (() => void) | undefined;
}): Promise<AtomCommandResult<void, unknown>> {
  for (const { environmentId, keybindings, project } of targets) {
    const scriptsIn = (settings: ServerSettings) =>
      targetScripts({ settings, ...(project ? { project } : {}) });
    // A project's entry is replaced whole, so it's built from the settings held when the save starts.
    const result = await commands.save(environmentId, (latest) => {
      const nextScripts = transform(scriptsIn(latest));
      if (!project) return { defaultProjectScripts: nextScripts ?? [] };
      return {
        projectSettingsOverrides: {
          [project.id]:
            nextScripts === null
              ? clearProjectSettingsOverrides(latest, project.id, ["defaultProjectScripts"])
              : {
                  ...latest.projectSettingsOverrides[project.id],
                  defaultProjectScripts: nextScripts,
                },
        },
      };
    });
    if (result._tag === "Failure") return mapAtomCommandResult(result, () => undefined);
    const { settings, previous } = result.value;
    const current = scriptsIn(previous);
    const nextScripts = transform(current);
    const effectiveScripts = nextScripts ?? previous.defaultProjectScripts;
    onSettingsSaved?.();
    const changedIds = scriptId
      ? [scriptId]
      : [...new Set([...current.map((script) => script.id), ...removedIds])].filter(
          (id) => !effectiveScripts.some((next) => next.id === id),
        );
    for (const id of changedIds) {
      if (keybinding === undefined && effectiveScripts.some((script) => script.id === id)) {
        continue;
      }
      const command = commandForProjectScript(id);
      const previousValue = keybindingValueForCommand(keybindings, command);
      const previous = previousValue
        ? decodeProjectScriptKeybindingRule({ keybinding: previousValue, command })
        : null;
      const next = decodeProjectScriptKeybindingRule({ keybinding, command });
      const retainedElsewhere =
        !nextScripts?.some((script) => script.id === id) &&
        ((project && settings.defaultProjectScripts.some((script) => script.id === id)) ||
          Object.entries(settings.projectSettingsOverrides).some(
            ([projectId, entry]) =>
              projectId !== project?.id &&
              entry.defaultProjectScripts?.some((script) => script.id === id),
          ) ||
          projects.some(
            (other) =>
              other.environmentId === environmentId &&
              other.id !== project?.id &&
              resolveProjectScripts(settings, other).some((script) => script.id === id),
          ));
      const bindingResult = next
        ? await commands.upsertKeybinding(
            environmentId,
            previous && previous.key !== next.key ? { ...next, replace: previous } : next,
          )
        : previous && !retainedElsewhere
          ? await commands.removeKeybinding(environmentId, previous)
          : null;
      if (bindingResult?._tag === "Failure") {
        return mapAtomCommandResult(bindingResult, () => undefined);
      }
    }
  }
  return AsyncResult.success(undefined);
}

/** The `t3.json` actions some checkout doesn't have yet. */
export const missingProjectActions = (
  fileScripts: ReadonlyArray<T3ProjectFileScript>,
  targets: ReadonlyArray<ProjectActionTarget>,
): ReadonlyArray<T3ProjectFileScript> =>
  fileScripts.filter((file) =>
    targets.some((target) => importableProjectActions([file], targetScripts(target)).length > 0),
  );

/** Adds a `t3.json` action to the checkouts without it, under the id it has in the others. */
export async function importProjectAction({
  file,
  targets,
  ...write
}: WriteInput & { readonly file: T3ProjectFileScript }): Promise<AtomCommandResult<void, unknown>> {
  const lacks = (target: ProjectActionTarget) =>
    importableProjectActions([file], targetScripts(target)).length > 0;
  const missing = targets.filter(lacks);
  if (missing.length === 0) return AsyncResult.success(undefined);
  const taken = (id: string) =>
    missing.some((target) => targetScripts(target).some((script) => script.id === id));
  const having = targets.find((target) => !lacks(target));
  const known =
    having &&
    targetScripts(having).find((script) => importableProjectActions([file], [script]).length === 0);
  const scriptId = known === undefined || taken(known.id) ? null : known.id;
  // Without a word on shortcuts, another project's action with this id keeps its own.
  const { keybinding: _keybinding, ...action } = projectActionFromFile(file);
  return submitProjectAction({
    ...write,
    targets: missing,
    scriptId,
    action,
    retryingCreation: scriptId !== null,
  });
}

/** Adds an action, or saves `scriptId`'s. It takes the setup and settle roles it claims. */
export async function submitProjectAction({
  scriptId,
  action,
  onActionCreated,
  retryingCreation = false,
  ...write
}: WriteInput & {
  readonly scriptId: string | null;
  readonly action: ProjectActionInput;
  /** Reports a new action's id once saved, so a retry updates it instead of adding another. */
  readonly onActionCreated?: ((scriptId: string) => void) | undefined;
  readonly retryingCreation?: boolean;
}): Promise<AtomCommandResult<void, unknown>> {
  const { targets, projects } = write;
  const existingIds = [
    ...projects.flatMap((project) => project.scripts),
    ...targets.flatMap(({ settings, project }) => [
      ...settings.defaultProjectScripts,
      ...Object.values(settings.projectSettingsOverrides).flatMap(
        (entry) => entry.defaultProjectScripts ?? [],
      ),
      ...(project?.scripts ?? []),
    ]),
  ].map((script) => script.id);
  const id = scriptId ?? nextProjectScriptId(action.name, existingIds);
  const next = buildProjectScript(id, action);
  const creating = scriptId === null || retryingCreation;
  // Another window may have deleted the action since the editor opened.
  if (
    !creating &&
    targets.some((target) => !targetScripts(target).some((script) => script.id === id))
  ) {
    return AsyncResult.failure(Cause.fail(translatableError(msg("Script not found."))));
  }
  return writeProjectActions({
    ...write,
    transform: (current) => {
      const updated = current.map((script) =>
        script.id === id ? next : releaseClaimedRoles(script, action),
      );
      // New here, or deleted while this edit waited for its turn, which must not drop the edit.
      return current.some((script) => script.id === id) ? updated : [...updated, next];
    },
    scriptId: id,
    keybinding: action.keybinding,
    onSettingsSaved: creating ? () => onActionCreated?.(id) : undefined,
  });
}

interface ActionServerConfig {
  readonly settings: ServerSettings;
  readonly keybindings: ResolvedKeybindingsConfig;
}

/**
 * Saves actions one at a time across a whole app. Each save replaces the full list, so it starts
 * from what the last one wrote, also before the server's push of it arrives.
 */
export function createProjectActionStore(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ActionServerConfig>>;
  readonly projectsAtom: Atom.Atom<ReadonlyArray<EnvironmentProject>>;
  readonly commands: ProjectActionCommands;
}) {
  const { registry } = input;
  const savingAtom = Atom.make(false).pipe(
    Atom.keepAlive,
    Atom.withLabel("project-actions:saving"),
  );
  const written = new Map<
    EnvironmentId,
    { readonly before: ServerSettings; readonly after: ServerSettings }
  >();
  const commands: ProjectActionCommands = {
    ...input.commands,
    save: async (environmentId, patchFor) => {
      // Read before the write: settings pushed while it runs are newer than its answer.
      const before = registry.get(input.serverConfigsAtom).get(environmentId)?.settings;
      const result = await input.commands.save(environmentId, patchFor);
      if (result._tag === "Success" && before !== undefined) {
        written.set(environmentId, { before, after: result.value.settings });
      }
      return result;
    },
  };
  /** One target for each checkout whose settings are loaded. */
  const targetsOf = (
    members: ReadonlyArray<EnvironmentProject>,
    configs: ReadonlyMap<EnvironmentId, ActionServerConfig>,
  ): ReadonlyArray<ProjectActionTarget> =>
    members.flatMap((project) => {
      const { environmentId } = project;
      const config = configs.get(environmentId);
      if (config === undefined) return [];
      const last = written.get(environmentId);
      const settings = last?.before === config.settings ? last.after : config.settings;
      return [{ environmentId, settings, keybindings: config.keybindings, project }];
    });
  return {
    savingAtom,
    targetsOf,
    /** Resolves null when another save is still running. */
    save: async (
      members: ReadonlyArray<EnvironmentProject>,
      write: (context: WriteInput) => Promise<AtomCommandResult<void, unknown>>,
    ): Promise<AtomCommandResult<void, unknown> | null> => {
      if (registry.get(savingAtom)) return null;
      registry.set(savingAtom, true);
      try {
        const targets = targetsOf(members, registry.get(input.serverConfigsAtom));
        // A machine can go away while a question about the change is open.
        if (targets.length < members.length) {
          return AsyncResult.failure(
            Cause.fail(
              translatableError(msg("Connect every machine with this project to change this.")),
            ),
          );
        }
        return await write({
          targets,
          projects: registry.get(input.projectsAtom),
          commands,
        });
      } finally {
        registry.set(savingAtom, false);
      }
    },
  };
}

/** Whether another device changed the action in any checkout since its draft began, other than to `next`. */
export function projectActionChangedSince(
  base: ProjectActionInput,
  row: ProjectActionRow,
  next: ProjectActionInput,
): boolean {
  const content = (action: ProjectActionInput) => JSON.stringify(buildProjectScript("", action));
  const expected = [content(base), content(next)];
  return row.targets.some((target) => {
    const script = targetScripts(target).find((entry) => entry.id === row.script.id);
    return script !== undefined && !expected.includes(content(projectActionInput(script)));
  });
}
