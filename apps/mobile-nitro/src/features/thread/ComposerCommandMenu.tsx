import { useAtomValue } from "@effect/atom-react";
import {
  formatComposerModelMention,
  rankComposerModelMentions,
} from "@t3tools/client-runtime/composer-model-mentions";
import {
  dedupeProviderSkillsByName,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  isProviderSkillUserInvocable,
  type ProviderSkillSourceKind,
  resolveProviderSkillSourceKind,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import {
  AuthFilesystemReadScope,
  type EnvironmentId,
  type ProjectSearchEntriesResult,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import {
  type ComposerTrigger,
  type ComposerTriggerKind,
  serializeComposerFileLink,
} from "@t3tools/shared/composerTrigger";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import { AsyncResult, Atom } from "effect/reactivity";
import { memo, useEffect, useState } from "react";
import { LiquidGlassView } from "react-nitro-glass";
import { ScrollView, ScrollViewContent, Text, View } from "react-nitro-renderer";

import { openModelPicker, useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import type { ModelOption } from "../modelPicker/modelOptions.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { projectEnvironment } from "../../state/projects.ts";
import { providerWorkspaceSnapshotRefresh } from "../../state/providerWorkspace.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects, environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";

// apps/mobile's useComposerPathSearch.
const PATH_SEARCH_DEBOUNCE_MS = 200;
const PATH_SEARCH_LIMIT = 20;
const MAX_LIST_HEIGHT = 180;

type CommandItem =
  | {
      readonly id: string;
      readonly type: "model-picker";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "provider-slash-command";
      readonly command: ServerProviderSlashCommand;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "skill";
      readonly skill: ServerProviderSkill;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "path";
      readonly path: string;
      readonly kind: "file" | "directory";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "model";
      readonly option: ModelOption;
      readonly label: string;
      readonly description: string;
    };

/** Replaces the trigger's range of the draft with `replacement`. */
export type ComposerMenuEdit = (trigger: ComposerTrigger, replacement: string) => void;

const IDLE_REFRESH = Atom.make<unknown>(null);
const NO_PROJECT = Atom.make(null);
const NO_WORKTREE = Atom.make<string | null>(null);
const NO_ENTRIES = Atom.make(AsyncResult.initial<ProjectSearchEntriesResult, never>(false));

/** apps/mobile's composerSlashSkillSearch: lower is better, null when the skill does not match. */
function scoreSlashSkillQuery(skill: ServerProviderSkill, query: string): number | null {
  if (!skill.enabled) return null;
  const skillQuery =
    query === "skill" ? "" : query.startsWith("skill:") ? query.slice("skill:".length) : query;
  if (!skillQuery) return 0;
  const scores = [
    scoreQueryMatch({
      value: skill.name.toLowerCase(),
      query: skillQuery,
      exactBase: 0,
      prefixBase: 2,
      boundaryBase: 4,
      includesBase: 6,
      boundaryMarkers: ["-", "_", "/"],
    }),
    scoreQueryMatch({
      value: skill.displayName?.toLowerCase() ?? "",
      query: skillQuery,
      exactBase: 1,
      prefixBase: 3,
      boundaryBase: 5,
      includesBase: 7,
    }),
    scoreQueryMatch({
      value: skill.shortDescription?.toLowerCase() ?? "",
      query: skillQuery,
      exactBase: 20,
      prefixBase: 22,
      boundaryBase: 24,
      includesBase: 26,
    }),
    scoreQueryMatch({
      value: skill.description?.toLowerCase() ?? "",
      query: skillQuery,
      exactBase: 30,
      prefixBase: 32,
      boundaryBase: 34,
      includesBase: 36,
    }),
  ].filter((score): score is number => score !== null);
  return scores.length > 0 ? Math.min(...scores) : null;
}

function skillItem(skill: ServerProviderSkill, label: string): CommandItem {
  return {
    id: `skill:${skill.name}`,
    type: "skill",
    skill,
    label,
    description: skill.shortDescription ?? skill.description ?? "",
  };
}

/** `/`: apps/mobile's T3 and provider commands, then skills. */
function slashItems(input: {
  readonly trigger: ComposerTrigger;
  readonly provider: ServerProvider | null;
  readonly cwd: string | null;
  readonly hasThread: boolean;
}): CommandItem[] {
  const query = input.trigger.query.toLowerCase();
  const items: CommandItem[] = "model".includes(query)
    ? [{ id: "cmd:model", type: "model-picker", label: "/model", description: "Switch model" }]
    : [];
  const skills = input.provider ? resolveProviderSkillsForCwd(input.provider, input.cwd) : [];
  const visibleSkills = getProviderSkillsForSlashMenu(skills, true);
  // Providers expand commands only at the start of a message.
  if (input.trigger.rangeStart === 0 && input.provider) {
    const commands = getProviderSlashCommandsForSlashMenu(
      resolveProviderSlashCommandsForCwd(input.provider, input.cwd),
      visibleSkills,
    );
    for (const command of commands) {
      if (!command.name.toLowerCase().includes(query)) continue;
      // T3's own usage-limits sheet is not ported; sent as text, the provider would not know it.
      if (command.name === USAGE_LIMITS_COMMAND.name) continue;
      if (command.name === "compact" && !input.hasThread) continue;
      if (!input.hasThread && input.provider.driver === "codex" && command.name === "feedback") {
        continue;
      }
      items.push({
        id: `pcmd:${command.name}`,
        type: "provider-slash-command",
        command,
        label: `/${command.name}`,
        description: command.description ?? "",
      });
    }
  }
  const ranked = visibleSkills
    .flatMap((skill) => {
      const score = scoreSlashSkillQuery(skill, query);
      return score === null ? [] : [{ skill, score }];
    })
    .sort((left, right) => left.score - right.score)
    .map(({ skill }) => skillItem(skill, `skill:${skill.name}`));
  return [...items, ...ranked];
}

/** `$`: apps/mobile's skill ranking, 20 at most. */
function skillItems(trigger: ComposerTrigger, provider: ServerProvider | null, cwd: string | null) {
  const skills = dedupeProviderSkillsByName(
    (provider ? resolveProviderSkillsForCwd(provider, cwd) : []).filter(
      isProviderSkillUserInvocable,
    ),
  );
  const query = normalizeSearchQuery(trigger.query, { trimLeadingPattern: /^\p{Sc}+/u });
  if (!query) {
    return skills.slice(0, 20).map((skill) => skillItem(skill, skill.displayName ?? skill.name));
  }
  const ranked: Array<{ item: ServerProviderSkill; score: number; tieBreaker: string }> = [];
  for (const skill of skills) {
    const displayLabel = (skill.displayName ?? skill.name).toLowerCase();
    const scores = [
      scoreQueryMatch({
        value: skill.name.toLowerCase(),
        query,
        exactBase: 0,
        prefixBase: 2,
        boundaryBase: 4,
        includesBase: 6,
        fuzzyBase: 100,
        boundaryMarkers: ["-", "_", "/"],
      }),
      scoreQueryMatch({
        value: displayLabel,
        query,
        exactBase: 1,
        prefixBase: 3,
        boundaryBase: 5,
        includesBase: 7,
        fuzzyBase: 110,
      }),
      scoreQueryMatch({
        value: skill.shortDescription?.toLowerCase() ?? "",
        query,
        exactBase: 20,
        prefixBase: 22,
        boundaryBase: 24,
        includesBase: 26,
      }),
      scoreQueryMatch({
        value: skill.description?.toLowerCase() ?? "",
        query,
        exactBase: 30,
        prefixBase: 32,
        boundaryBase: 34,
        includesBase: 36,
      }),
    ].filter((score): score is number => score !== null);
    if (scores.length > 0) {
      insertRankedSearchResult(
        ranked,
        {
          item: skill,
          score: Math.min(...scores),
          tieBreaker: `${displayLabel}\u0000${skill.name}`,
        },
        20,
      );
    }
  }
  return ranked.map(({ item }) => skillItem(item, item.displayName ?? item.name));
}

/** `@` models: any ready provider's, as apps/mobile mentions them. */
function modelItems(
  options: ReadonlyArray<ModelOption>,
  providers: ReadonlyArray<ServerProvider>,
  query: string,
): CommandItem[] {
  const ready = new Set(
    providers
      .filter(
        (provider) =>
          provider.installed &&
          provider.status === "ready" &&
          provider.auth.status !== "unauthenticated" &&
          provider.availability !== "unavailable",
      )
      .map((provider) => provider.instanceId),
  );
  return rankComposerModelMentions(
    options.filter((option) => ready.has(option.selection.instanceId) && !option.isLegacy),
    query,
    (option) => ({
      name: option.label,
      driverKind: option.driver,
      providerDisplayName: option.providerLabel,
    }),
  ).map((option) => ({
    id: `model:${option.key}`,
    type: "model",
    option,
    label: option.label,
    description: option.providerLabel,
  }));
}

function replacementFor(item: CommandItem): string {
  switch (item.type) {
    case "path":
      return `${serializeComposerFileLink(item.path)} `;
    case "skill":
      return `$${item.skill.name} `;
    case "provider-slash-command":
      return `/${item.command.name} `;
    case "model":
      return `${formatComposerModelMention(item.option.selection.instanceId, item.option.selection.model)} `;
    case "model-picker":
      return "";
  }
}

/** The project's files matching an `@` query, debounced and only where the session reads files. */
function usePathSearch(environmentId: EnvironmentId, cwd: string | null, query: string | null) {
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const target = cwd === null || query === null ? null : `${cwd}\u0000${query.trim()}`;
  const [settled, setSettled] = useState(target);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(target), PATH_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [target]);
  const [settledCwd, settledQuery] = settled?.split("\u0000") ?? [];
  const result = useAtomValue(
    canReadFiles && settledCwd !== undefined && settledQuery !== undefined
      ? projectEnvironment.searchEntries({
          environmentId,
          input: {
            cwd: settledCwd,
            query: settledQuery.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ""),
            limit: PATH_SEARCH_LIMIT,
          },
        })
      : NO_ENTRIES,
  );
  const sameCheckout = settledCwd === cwd;
  return sameCheckout ? (AsyncResult.getOrElse(result, () => null)?.entries ?? []) : [];
}

const SKILL_SOURCE_SYMBOL: Record<ProviderSkillSourceKind, string> = {
  app: "square.grid.2x2",
  repo: "folder",
  project: "folder",
  personal: "person.crop.circle",
  system: "gearshape",
  other: "cube",
};

function ItemIcon(props: { readonly item: CommandItem; readonly theme: Theme }) {
  const { item, theme } = props;
  if (item.type === "model") return <ProviderIcon driver={item.option.driver} size={16} />;
  const name =
    item.type === "path"
      ? item.kind === "directory"
        ? "folder"
        : "doc"
      : item.type === "skill"
        ? SKILL_SOURCE_SYMBOL[resolveProviderSkillSourceKind(item.skill)]
        : "terminal";
  return <Icon name={name} size={item.type === "path" ? 16 : 14} color={theme.iconSubtle} />;
}

function groupLabel(kind: ComposerTriggerKind, items: ReadonlyArray<CommandItem>): string | null {
  switch (kind) {
    case "slash-command":
      return "COMMANDS";
    case "skill":
      return "SKILLS";
    case "path":
      return items.every((item) => item.type === "path") ? "FILES" : "MENTIONS";
    case "pull-request":
      return null;
  }
}

function Row(props: {
  readonly item: CommandItem;
  readonly slashSkill: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const { item } = props;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <ItemIcon item={item} theme={theme} />
      {props.slashSkill && item.type === "skill" ? (
        <View layout={{ flexDirection: "row", flexShrink: 0 }}>
          <Text fontSize={16} fontWeight="medium" color={theme.muted} numberOfLines={1}>
            skill:
          </Text>
          <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {formatProviderSkillDisplayName(item.skill)}
          </Text>
        </View>
      ) : (
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flexShrink: 0 }}
        >
          {item.label}
        </Text>
      )}
      {item.description === "" ? null : (
        <Text
          fontSize={13}
          color={theme.muted}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {item.description}
        </Text>
      )}
    </Pressable>
  );
}

function MenuPopover(props: {
  readonly threadRef: ScopedThreadRef;
  readonly trigger: ComposerTrigger;
  readonly provider: ServerProvider | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly options: ReadonlyArray<ModelOption>;
  readonly cwd: string | null;
  readonly hasThread: boolean;
  readonly onEdit: ComposerMenuEdit;
}) {
  const theme = useTheme();
  const { trigger } = props;
  const pathEntries = usePathSearch(
    props.threadRef.environmentId,
    trigger.kind === "path" ? props.cwd : null,
    trigger.kind === "path" ? trigger.query : null,
  );
  const items: CommandItem[] =
    trigger.kind === "slash-command"
      ? slashItems({
          trigger,
          provider: props.provider,
          cwd: props.cwd,
          hasThread: props.hasThread,
        })
      : trigger.kind === "skill"
        ? skillItems(trigger, props.provider, props.cwd)
        : trigger.kind === "path"
          ? [
              ...modelItems(props.options, props.providers, trigger.query),
              ...pathEntries.map((entry): CommandItem => {
                const parts = entry.path.normalize("NFC").split("/");
                return {
                  id: `path:${entry.path}`,
                  type: "path",
                  path: entry.path,
                  kind: entry.kind,
                  label: parts[parts.length - 1] ?? entry.path,
                  description: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
                };
              }),
            ]
          : [];
  if (items.length === 0) return null;
  const label = groupLabel(trigger.kind, items);
  const select = (item: CommandItem) => {
    props.onEdit(trigger, replacementFor(item));
    if (item.type === "model-picker") openModelPicker(props.threadRef);
  };
  return (
    <View style={{ cornerRadius: 16 }} layout={{ overflow: "hidden" }}>
      <LiquidGlassView
        effect="clear"
        tintColor={theme.glassSurface}
        interactive={false}
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      />
      {label === null ? null : (
        <Text
          fontSize={11}
          fontWeight="bold"
          color={theme.muted}
          layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 4 }}
        >
          {label}
        </Text>
      )}
      <ScrollView layout={{ flex: undefined, maxHeight: MAX_LIST_HEIGHT }}>
        <ScrollViewContent>
          {items.map((item, index) => (
            <View key={item.id}>
              {index === 0 ? null : (
                <View layout={{ height: 0.5 }} style={{ background: theme.border }} />
              )}
              <Row
                item={item}
                slashSkill={trigger.kind === "slash-command" && item.type === "skill"}
                onPress={() => select(item)}
              />
            </View>
          ))}
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

/**
 * apps/mobile's composer command menu: `/` commands and skills, `$` skills, `@` models and files,
 * in a glass popover above the composer. Mounted with the composer so the provider's skills for
 * this checkout are scanned before the first `/`; it re-renders only when the trigger changes.
 */
export const ComposerCommandMenu = memo(
  function ComposerCommandMenu(props: {
    readonly threadRef: ScopedThreadRef;
    /** Null hides the popover. */
    readonly trigger: ComposerTrigger | null;
    /** Whether the composer is an existing thread's rather than a new-thread draft's. */
    readonly hasThread: boolean;
    /** Must keep its identity across renders. */
    readonly onEdit: ComposerMenuEdit;
  }) {
    const picks = useThreadPicks(props.threadRef);
    const environmentId = props.threadRef.environmentId;
    const project = useAtomValue(
      picks.projectId
        ? environmentProjects.projectAtom({ environmentId, projectId: picks.projectId })
        : NO_PROJECT,
    );
    const worktree = useAtomValue(
      props.hasThread ? environmentThreadDetails.worktreePathAtom(props.threadRef) : NO_WORKTREE,
    );
    const cwd = worktree ?? (project?.workspaceRoot || null);
    const providers = picks.config?.providers ?? [];
    const provider =
      providers.find((candidate) => candidate.instanceId === picks.selection?.instanceId) ?? null;
    useAtomValue(
      cwd && provider
        ? providerWorkspaceSnapshotRefresh({ environmentId, instanceId: provider.instanceId, cwd })
        : IDLE_REFRESH,
    );
    // Pull request mentions (`#`) attach context records, which this composer does not send yet.
    if (props.trigger === null || props.trigger.kind === "pull-request") return null;
    return (
      <MenuPopover
        threadRef={props.threadRef}
        trigger={props.trigger}
        provider={provider}
        providers={providers}
        options={picks.options}
        cwd={cwd}
        hasThread={props.hasThread}
        onEdit={props.onEdit}
      />
    );
  },
  (previous, next) =>
    previous.trigger === next.trigger &&
    previous.hasThread === next.hasThread &&
    previous.onEdit === next.onEdit &&
    previous.threadRef.environmentId === next.threadRef.environmentId &&
    previous.threadRef.threadId === next.threadRef.threadId,
);
