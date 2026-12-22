import {
  MAX_SCRIPT_ID_LENGTH,
  SCRIPT_RUN_COMMAND_PATTERN,
  type EnvironmentId,
  type KeybindingCommand,
  type KeybindingRule,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ServerRemoveKeybindingInput,
  type ServerSettings,
  type ServerSettingsPatch,
  type ServerUpsertKeybindingInput,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { mapAtomCommandResult, type AtomCommandResult } from "./runtime.ts";

const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);
const [SCRIPT_RUN_PREFIX, , SCRIPT_RUN_SUFFIX] = SCRIPT_RUN_COMMAND_PATTERN.parts;

export function commandForProjectScript(scriptId: string): KeybindingCommand | null {
  const command = `script.${scriptId}.run`;
  return isScriptRunCommand(command) ? command : null;
}

export function projectScriptIdFromCommand(command: string): string | null {
  const trimmed = command.trim();
  // Shortcut matching calls this on keystrokes, and the schema check is slow.
  if (!trimmed.startsWith(SCRIPT_RUN_PREFIX.literal) || !isScriptRunCommand(trimmed)) {
    return null;
  }
  return trimmed.slice(SCRIPT_RUN_PREFIX.literal.length, -SCRIPT_RUN_SUFFIX.literal.length);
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

  // Ends because `taken` is finite.
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${baseId}-${suffix}`;
    const safeCandidate =
      candidate.length <= MAX_SCRIPT_ID_LENGTH
        ? candidate
        : `${baseId.slice(0, Math.max(1, MAX_SCRIPT_ID_LENGTH - String(suffix).length - 1))}-${suffix}`;
    if (!taken.has(safeCandidate)) return safeCandidate;
  }
}

export function copyProjectScripts(
  source: readonly ProjectScript[],
  destination: readonly ProjectScript[],
  existingIds: Iterable<string>,
): ProjectScript[] {
  const taken = new Set([...existingIds, ...destination.map((script) => script.id)]);
  const matched = new Set<string>();
  return source.map((script) => {
    const previous = destination.find(
      (candidate) =>
        !matched.has(candidate.id) && candidate.name.toLowerCase() === script.name.toLowerCase(),
    );
    const id = previous?.id ?? nextProjectScriptId(script.name, taken);
    matched.add(id);
    taken.add(id);
    return { ...script, id };
  });
}

export function shortcutToKeybindingParts(shortcut: KeybindingShortcut): ReadonlyArray<string> {
  const parts: string[] = [];
  if (shortcut.modKey) parts.push("mod");
  if (shortcut.metaKey) parts.push("meta");
  if (shortcut.ctrlKey) parts.push("ctrl");
  if (shortcut.altKey) parts.push("alt");
  if (shortcut.shiftKey) parts.push("shift");
  parts.push(shortcut.key === " " ? "space" : shortcut.key === "escape" ? "esc" : shortcut.key);
  return parts;
}

export function shortcutToKeybindingInput(shortcut: KeybindingShortcut): string {
  return shortcutToKeybindingParts(shortcut).join("+");
}

export function whenAstToExpression(node: KeybindingWhenNode | undefined): string {
  if (!node) return "";
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!${wrapWhenExpression(node.node)}`;
    case "and":
      return `${wrapWhenExpression(node.left)} && ${wrapWhenExpression(node.right)}`;
    case "or":
      return `${wrapWhenExpression(node.left)} || ${wrapWhenExpression(node.right)}`;
  }
}

function wrapWhenExpression(node: KeybindingWhenNode): string {
  if (node.type === "identifier" || node.type === "not") return whenAstToExpression(node);
  return `(${whenAstToExpression(node)})`;
}

const WHEN_PRECEDENCE = { or: 1, and: 2, not: 3, identifier: 3 } as const;

/**
 * The shortest text that parses back to the same tree. Never longer than the stored condition,
 * so a removal stays within the contract's length limit, which the spaced form can exceed.
 */
function compactWhenExpression(node: KeybindingWhenNode, minPrecedence = 1): string {
  if (node.type === "identifier") return node.name;
  if (node.type === "not") return `!${compactWhenExpression(node.node, WHEN_PRECEDENCE.not)}`;
  const precedence = WHEN_PRECEDENCE[node.type];
  // Both operators group to the left, so an equal one on the right keeps its parentheses.
  const text = `${compactWhenExpression(node.left, precedence)}${node.type === "and" ? "&&" : "||"}${compactWhenExpression(node.right, precedence + 1)}`;
  return precedence < minPrecedence ? `(${text})` : text;
}

/** The command's last unconditional shortcut, which is the one action editors show. */
export function keybindingValueForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand | null,
): string | null {
  if (command === null) return null;
  const binding = keybindings.findLast((entry) => entry.command === command && !entry.whenAst);
  return binding ? shortcutToKeybindingInput(binding.shortcut) : null;
}

export interface ProjectScriptWriteTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: ServerSettings;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly project?: { readonly id: ProjectId; readonly scripts: readonly ProjectScript[] };
}

interface EnvironmentProjectScripts {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly scripts: readonly ProjectScript[];
}

export interface ProjectScriptCommands<E> {
  readonly updateSettings: (request: {
    environmentId: EnvironmentId;
    input: { patch: ServerSettingsPatch };
  }) => Promise<AtomCommandResult<ServerSettings, E>>;
  readonly upsertKeybinding: (request: {
    environmentId: EnvironmentId;
    input: ServerUpsertKeybindingInput;
  }) => Promise<AtomCommandResult<unknown, E>>;
  readonly removeKeybinding: (request: {
    environmentId: EnvironmentId;
    input: ServerRemoveKeybindingInput;
  }) => Promise<AtomCommandResult<unknown, E>>;
}

// A settings write can commit before its shortcut cleanup succeeds. Keep that cleanup for a
// later retry in this client session, even after the screen that started it closes.
const pendingShortcutRemovals = new Map<string, Set<string>>();

/**
 * Saves the transformed action list to each target in turn, then updates shortcuts.
 * Stops at the first failure and reports the targets whose settings were already saved.
 */
export async function writeProjectScripts<E>(input: {
  readonly targets: readonly ProjectScriptWriteTarget[];
  /** Every known project, so a shortcut another project still uses is kept. */
  readonly projects: readonly EnvironmentProjectScripts[];
  /** Returning null clears the project's override. */
  readonly transform: (current: readonly ProjectScript[]) => readonly ProjectScript[] | null;
  readonly commands: ProjectScriptCommands<E>;
  readonly scriptId?: string | undefined;
  /** The shortcut for `scriptId`: a rule to set, null to clear, undefined to leave alone. */
  readonly shortcut?: KeybindingRule | null | undefined;
  readonly onSettingsSaved?: (() => void) | undefined;
}): Promise<{ result: AtomCommandResult<void, E>; savedTargets: readonly string[] }> {
  const { projects, transform, commands, scriptId, shortcut } = input;
  const savedSettings = new Map<EnvironmentId, ServerSettings>();
  const savedTargets: string[] = [];
  const failed = (result: AtomCommandResult<unknown, E>) => ({
    result: mapAtomCommandResult(result, () => undefined),
    savedTargets,
  });
  for (const target of input.targets) {
    const { environmentId, label, keybindings, project } = target;
    let settings = savedSettings.get(environmentId) ?? target.settings;
    const current = project
      ? resolveProjectScripts(settings, project)
      : settings.defaultProjectScripts;
    const nextScripts = transform(current);
    const effectiveScripts = nextScripts ?? settings.defaultProjectScripts;
    const saved = await commands.updateSettings({
      environmentId,
      input: {
        patch: project
          ? {
              projectSettingsOverrides: {
                [project.id]:
                  nextScripts === null
                    ? clearProjectSettingsOverrides(settings, project.id, ["defaultProjectScripts"])
                    : {
                        ...settings.projectSettingsOverrides[project.id],
                        defaultProjectScripts: nextScripts,
                      },
              },
            }
          : { defaultProjectScripts: nextScripts ?? [] },
      },
    });
    if (saved._tag === "Failure") return failed(saved);
    settings = saved.value;
    savedSettings.set(environmentId, settings);
    savedTargets.push(label);
    input.onSettingsSaved?.();

    const targetKey = JSON.stringify([environmentId, project?.id ?? null]);
    const pendingRemovals = pendingShortcutRemovals.get(targetKey) ?? new Set<string>();
    for (const script of current) {
      if (!effectiveScripts.some((next) => next.id === script.id)) pendingRemovals.add(script.id);
    }
    if (pendingRemovals.size > 0) pendingShortcutRemovals.set(targetKey, pendingRemovals);

    const changedIds = new Set([...pendingRemovals, ...(scriptId ? [scriptId] : [])]);
    for (const id of changedIds) {
      const exists = effectiveScripts.some((script) => script.id === id);
      if ((id !== scriptId || shortcut === undefined) && exists) {
        pendingRemovals.delete(id);
        continue;
      }
      const command = commandForProjectScript(id);
      const previousKey = keybindingValueForCommand(keybindings, command);
      const previous = command && previousKey ? { key: previousKey, command } : null;
      const next = id === scriptId ? (shortcut ?? null) : null;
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
      if (next) {
        const result = await commands.upsertKeybinding({
          environmentId,
          input: previous && previous.key !== next.key ? { ...next, replace: previous } : next,
        });
        if (result._tag === "Failure") return failed(result);
      } else if (!retainedElsewhere) {
        // A removed action leaves none of its shortcuts behind, conditional ones included.
        const stale = exists
          ? previous
            ? [previous]
            : []
          : keybindings
              .filter((binding) => binding.command === command)
              .map((binding) => ({
                command: binding.command,
                key: shortcutToKeybindingInput(binding.shortcut),
                ...(binding.whenAst ? { when: compactWhenExpression(binding.whenAst) } : {}),
              }));
        for (const rule of stale) {
          const result = await commands.removeKeybinding({ environmentId, input: rule });
          if (result._tag === "Failure") return failed(result);
        }
      }
      pendingRemovals.delete(id);
    }
    if (pendingRemovals.size === 0 && pendingShortcutRemovals.get(targetKey) === pendingRemovals) {
      pendingShortcutRemovals.delete(targetKey);
    }
  }
  const success: AtomCommandResult<unknown, E> = AsyncResult.success(undefined);
  return { result: mapAtomCommandResult(success, () => undefined), savedTargets };
}

export interface ProjectActionsSyncCheckout {
  readonly key: string;
  readonly label: string;
  readonly project: {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly scripts: readonly ProjectScript[];
  };
  /** Null unless the environment is connected. */
  readonly config: {
    readonly settings: ServerSettings;
    readonly keybindings: ResolvedKeybindingsConfig;
  } | null;
  readonly writable: boolean;
}

/** What syncing from `sourceKey` would copy, and which checkouts it would replace. */
export function planProjectActionsSync<C extends ProjectActionsSyncCheckout>(
  checkouts: readonly C[],
  sourceKey: string | null,
) {
  const sources = checkouts.filter((checkout) => checkout.config !== null);
  const source = sources.find((checkout) => checkout.key === sourceKey);
  const scripts = source?.config
    ? resolveProjectScripts(source.config.settings, source.project)
    : [];
  const destinations = source
    ? checkouts
        .filter((checkout) => checkout.project.environmentId !== source.project.environmentId)
        .map((checkout) => ({
          checkout,
          status:
            checkout.config === null
              ? ("offline" as const)
              : checkout.writable
                ? ("ready" as const)
                : ("readOnly" as const),
        }))
    : [];
  const targets = destinations.flatMap(({ checkout }) =>
    checkout.config
      ? [
          {
            environmentId: checkout.project.environmentId,
            label: checkout.label,
            settings: checkout.config.settings,
            keybindings: checkout.config.keybindings,
            project: checkout.project,
          },
        ]
      : [],
  );
  const canSync = targets.length > 0 && destinations.every(({ status }) => status !== "readOnly");
  return { sources, source, scripts, destinations, targets, canSync };
}

/** Ids a copied action must not take: shortcuts are keyed by script id. */
export function takenProjectScriptIds(
  projects: readonly { readonly scripts: readonly ProjectScript[] }[],
  configs: readonly {
    readonly settings: ServerSettings;
    readonly keybindings: ResolvedKeybindingsConfig;
  }[],
): string[] {
  return [
    ...projects.flatMap((project) => project.scripts.map((script) => script.id)),
    ...configs.flatMap(({ settings, keybindings }) => [
      ...settings.defaultProjectScripts.map((script) => script.id),
      ...Object.values(settings.projectScriptOverrides).flatMap(
        (entry) => entry?.map((script) => script.id) ?? [],
      ),
      ...Object.values(settings.projectSettingsOverrides).flatMap(
        (entry) => entry.defaultProjectScripts?.map((script) => script.id) ?? [],
      ),
      ...keybindings.flatMap((binding) => projectScriptIdFromCommand(binding.command) ?? []),
    ]),
  ];
}

/** Builds the transform that replaces a destination's actions with copies of `source`. */
export function projectActionsSyncTransform(
  source: readonly ProjectScript[],
  takenIds: Iterable<string>,
) {
  const taken = new Set(takenIds);
  return (current: readonly ProjectScript[]) => {
    const copied = copyProjectScripts(source, current, taken);
    for (const script of copied) taken.add(script.id);
    return copied;
  };
}
