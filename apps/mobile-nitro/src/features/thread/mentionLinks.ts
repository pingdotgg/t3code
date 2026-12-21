import { useAtomValue } from "@effect/atom-react";
import {
  NO_SKILL_COMMANDS,
  providerSkillCommands,
  resolveProviderMentionSkillsForCwd,
  sentSkillCommand,
} from "@t3tools/client-runtime/providerSkills";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { leadingSkillCommand } from "@t3tools/shared/composerInlineTokens";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import { serverEnvironment } from "../../state/server.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";
import type { MarkdownStyleVariant } from "../markdown/markdownStyle.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  mentionCandidates,
  mentionedModelSources,
  mentionedSkills,
  mentionLinksJson,
  type MentionLinkTarget,
  mentionLinkTarget,
  type MentionModel,
  mentionModels,
  type MentionSkill,
  type MentionSkillCommand,
  mentionSkillCommand,
} from "./mentionLinks.logic.ts";
import { messageChipColor, messageTextColor } from "./threadLinkChips.logic.ts";

export type { MentionLinkTarget, MentionSkillCommand };

const NO_SKILLS: ReadonlyArray<MentionSkill> = [];
const NO_MODELS: ReadonlyArray<MentionModel> = [];
const noSkillsAtom = Atom.make(NO_SKILLS);
const noModelsAtom = Atom.make(NO_MODELS);

const decodeThreadKey = Schema.decodeUnknownSync(Schema.Tuple([EnvironmentId, ThreadId]));

/**
 * The skills of a thread's provider in its checkout, as apps/mobile's thread screen resolves
 * them. One atom per thread, and it keeps its value while the names do: provider status pushes
 * and the thread's own activity re-render no message.
 */
const threadSkillsAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = decodeThreadKey(JSON.parse(key));
  const ref = { environmentId, threadId };
  return Atom.make((get): ReadonlyArray<MentionSkill> => {
    const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
    const instanceId = shell?.modelSelection.instanceId;
    const provider = (get(serverEnvironment.providersValueAtom(environmentId)) ?? []).find(
      (candidate) => candidate.instanceId === instanceId,
    );
    if (provider === undefined) return NO_SKILLS;
    const cwd =
      get(environmentThreadDetails.worktreePathAtom(ref)) ??
      get(projectAtomOrNone(environmentId, shell?.projectId))?.workspaceRoot;
    const skills = resolveProviderMentionSkillsForCwd(
      provider,
      cwd,
      get(serverEnvironment.skillMentionsAtom(environmentId)),
    ).map(({ name, displayName, path }): MentionSkill => ({ name, displayName, path }));
    const previous = Option.getOrUndefined(get.self<ReadonlyArray<MentionSkill>>());
    return previous?.length === skills.length &&
      previous.every((skill, index) => {
        const next = skills[index]!;
        return (
          skill.name === next.name &&
          skill.displayName === next.displayName &&
          skill.path === next.path
        );
      })
      ? previous
      : skills;
  }).pipe(Atom.withLabel(`nitro:thread-skills:${key}`));
});

/** The skills whose `/name` the thread's provider runs at the start of a prompt. */
const threadSkillCommandsAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = decodeThreadKey(JSON.parse(key));
  const ref = { environmentId, threadId };
  return Atom.make((get): ReadonlySet<string> => {
    const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
    const instanceId = shell?.modelSelection.instanceId;
    const provider = (get(serverEnvironment.providersValueAtom(environmentId)) ?? []).find(
      (candidate) => candidate.instanceId === instanceId,
    );
    const cwd =
      get(environmentThreadDetails.worktreePathAtom(ref)) ??
      get(projectAtomOrNone(environmentId, shell?.projectId))?.workspaceRoot;
    const commands = providerSkillCommands(provider, cwd);
    // Keeps its value while the names do, as the thread's skills above.
    const previous = Option.getOrUndefined(get.self<ReadonlySet<string>>());
    return previous?.size === commands.size && [...commands].every((name) => previous.has(name))
      ? previous
      : commands;
  }).pipe(Atom.withLabel(`nitro:thread-skill-commands:${key}`));
});
const noSkillCommandsAtom = Atom.make(NO_SKILL_COMMANDS);

/**
 * The skill command a sent prompt ran, as apps/mobile's thread feed reads it: `prompt` is the
 * stored text and `shown` what the bubble draws. Only a prompt that starts with a command
 * subscribes to the thread's provider and skills.
 */
export function useSentSkillCommand(
  threadRef: ScopedThreadRef,
  prompt: string,
  shown: string,
): MentionSkillCommand | null {
  const key = JSON.stringify([threadRef.environmentId, threadRef.threadId]);
  const leading = leadingSkillCommand(prompt) !== null;
  const commands = useAtomValue(leading ? threadSkillCommandsAtom(key) : noSkillCommandsAtom);
  const skills = useAtomValue(commands.size > 0 ? threadSkillsAtom(key) : noSkillsAtom);
  return useMemo(
    () => sentSkillCommand({ commands, prompt, shown, skills }),
    [commands, prompt, shown, skills],
  );
}

/** apps/mobile's modelMentionsAtom: the models a message names, by its environment and sources. */
const modelMentionsAtom = Atom.family((key: string) => {
  const [environment = "", ...sources] = key.split("\n");
  const environmentId = EnvironmentId.make(environment);
  const wanted = new Set(sources);
  return Atom.make((get): ReadonlyArray<MentionModel> => {
    const models = mentionModels(
      get(serverEnvironment.providersValueAtom(environmentId)) ?? [],
      wanted,
    );
    const previous = Option.getOrUndefined(get.self<ReadonlyArray<MentionModel>>());
    return previous?.length === models.length &&
      previous.every((model, index) => {
        const next = models[index]!;
        return (
          model.source === next.source &&
          model.label === next.label &&
          model.providerLabel === next.providerLabel &&
          model.driver === next.driver
        );
      })
      ? previous
      : models;
  }).pipe(Atom.withLabel("nitro:model-mentions"));
});

export function hasMentionCandidates(text: string): boolean {
  const candidates = mentionCandidates(text);
  return candidates.skills || candidates.models;
}

/**
 * A message's `$skill` and model mentions as apps/mobile's chips: the `linksJson` entries that
 * make the renderer link and draw them, and what a mention's URL names for its tap and menu. It
 * subscribes to the thread's skills and the environment's models, so call it only from a
 * component mounted for text that `hasMentionCandidates`.
 */
export function useMentionLinks(
  threadRef: ScopedThreadRef,
  text: string,
  variant?: MarkdownStyleVariant,
  /** The skill command the message starts with, which draws as that skill's chip. */
  command?: MentionSkillCommand,
): {
  readonly linksJson: string;
  readonly target: (url: string) => MentionLinkTarget | null;
} {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const { environmentId, threadId } = threadRef;
  const candidates = mentionCandidates(text);
  const sources = useMemo(
    () => (candidates.models ? mentionedModelSources(text) : []),
    [candidates.models, text],
  );
  const threadSkills = useAtomValue(
    candidates.skills ? threadSkillsAtom(JSON.stringify([environmentId, threadId])) : noSkillsAtom,
  );
  const models = useAtomValue(
    sources.length > 0 ? modelMentionsAtom([environmentId, ...sources].join("\n")) : noModelsAtom,
  );
  const { regular, medium } = typography.nativeUiFonts;
  return useMemo(() => {
    const skills = mentionedSkills(text, threadSkills);
    const body = messageTextColor(theme, variant);
    const linked = mentionSkillCommand(text, command);
    return {
      linksJson: mentionLinksJson(
        skills,
        models,
        {
          color: (accent) => (accent === undefined ? body : messageChipColor(theme, accent, body)),
          fontFamily: medium === regular ? "" : medium,
        },
        linked && { ...linked, text },
      ),
      target: (url: string) => mentionLinkTarget(url, skills, models, linked),
    };
  }, [text, threadSkills, models, theme, variant, regular, medium, command]);
}
