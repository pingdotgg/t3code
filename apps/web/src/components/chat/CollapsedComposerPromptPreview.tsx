import { isProviderSkillUserInvocable } from "@t3tools/client-runtime/providerSkills";
import type { ServerProviderSkill } from "@t3tools/contracts";
import { assistantCitationLabel } from "@t3tools/shared/assistantCitations";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { fileDisplayName } from "@t3tools/shared/path";
import {
  CircleDashedIcon,
  ImageIcon,
  MessageCircleIcon,
  MessagesSquareIcon,
  MonitorIcon,
  MousePointerClickIcon,
  QuoteIcon,
  TerminalIcon,
} from "lucide-react";
import type { ReactElement } from "react";

import { splitPromptIntoComposerSegments } from "~/composer-editor-mentions";
import { composerFileNeedsReattach } from "~/composerDraftStore";
import type {
  ComposerDraftContextRecord,
  ComposerDraftContextRecords,
} from "../composerContextPresentation";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { ContextChipShell } from "../contextChipParts";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { SkillChipIcon } from "./SkillInlineText";

type Theme = "light" | "dark";

// Upload progress and PR state stay with the editor, so the row shows each reference by kind.
const CONTEXT_REFERENCE_ICONS: Record<
  ComposerDraftContextRecord["kind"],
  (label: string, theme: Theme) => ReactElement
> = {
  image: () => <ImageIcon />,
  file: (label, theme) => <PierreEntryIcon pathValue={label} kind="file" theme={theme} />,
  terminal: () => <TerminalIcon />,
  "preview-annotation": () => <MousePointerClickIcon />,
  "review-comment": () => <MessageCircleIcon />,
  thread: () => <MessagesSquareIcon />,
  environment: () => <MonitorIcon />,
};

// Mirrors the editor's chip: only a draft record of the same kind resolves a reference.
function resolvedContextRecord(
  records: ComposerDraftContextRecords,
  kind: string,
  contextId: string,
): ComposerDraftContextRecord | null {
  const entry = records.get(contextId);
  if (entry === undefined || entry.kind !== kind) return null;
  if (entry.kind === "file" && composerFileNeedsReattach(entry.record)) return null;
  return entry;
}

/**
 * The draft as the editor's chips, drawn inert: the collapsed row is a single button that
 * expands the composer, so these chips carry no popovers, links or focus stops.
 */
export function CollapsedComposerPromptPreview(props: {
  prompt: string;
  skills: ReadonlyArray<ServerProviderSkill>;
  contextRecords: ComposerDraftContextRecords;
  theme: Theme;
}) {
  const findUserInvocableSkill = (name: string, caseInsensitive = false) => {
    const exact = props.skills.find(
      (candidate) => candidate.name === name && isProviderSkillUserInvocable(candidate),
    );
    if (exact || !caseInsensitive) return exact;
    const lower = name.toLowerCase();
    return props.skills.find(
      (candidate) =>
        candidate.name.toLowerCase() === lower && isProviderSkillUserInvocable(candidate),
    );
  };
  let offset = 0;
  return splitPromptIntoComposerSegments(props.prompt, {
    isLeadingSlashSkill: (name) => findUserInvocableSkill(name, true) !== undefined,
  }).map((segment) => {
    const key = offset;
    offset += segment.type === "text" ? segment.text.length : segment.source.length;
    switch (segment.type) {
      case "text":
        return segment.text;
      // The editor's model chip is a popover trigger, which cannot nest in the row's button.
      case "model":
        return segment.source;
      case "citation":
        return (
          <ContextChip key={key} kind="citation">
            <QuoteIcon aria-hidden="true" />
            <ContextChipLabel className="max-w-[16em]">
              {assistantCitationLabel(segment.citation)}
            </ContextChipLabel>
          </ContextChip>
        );
      case "mention":
        return (
          <ContextChipShell
            key={key}
            kind="mention"
            icon={<PierreEntryIcon pathValue={segment.path} kind="file" theme={props.theme} />}
            label={fileDisplayName(segment.path)}
          />
        );
      case "context-reference": {
        const entry = resolvedContextRecord(props.contextRecords, segment.kind, segment.contextId);
        return entry ? (
          <ContextChipShell
            key={key}
            kind={entry.kind}
            icon={CONTEXT_REFERENCE_ICONS[entry.kind](segment.label, props.theme)}
            label={segment.label}
          />
        ) : (
          <ContextChipShell
            key={key}
            state="unresolved"
            icon={<CircleDashedIcon />}
            label={segment.label}
          />
        );
      }
      case "skill": {
        const skill = findUserInvocableSkill(segment.name, segment.source.startsWith("/"));
        return skill ? (
          <ContextChip key={key} kind="skill">
            <SkillChipIcon />
            <ContextChipLabel>{formatProviderSkillDisplayName(skill)}</ContextChipLabel>
          </ContextChip>
        ) : (
          segment.source
        );
      }
    }
  });
}
