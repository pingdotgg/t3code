import { errorDisplayMessage } from "@t2code/client-runtime/errors";
import { providerSkillHasFile } from "@t2code/client-runtime/providerSkills";
import {
  pastedSecretReferenceFiles,
  secretRequestPrivacyNote,
} from "@t2code/client-runtime/secret-request";
import * as Dialog from "./ui/Dialog";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { ComposerContextId } from "@t2code/contracts/composerContext";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { settlePromise, squashAtomCommandFailure } from "@t2code/client-runtime/state/runtime";
import { useMessages, T, useGT, plural, part } from "gt-react-native";
import { useEffect, useState } from "react";
import { encodeComposerContextFragment } from "@t2code/shared/composerContextClipboard";
import { collectComposerContextReferences } from "@t2code/shared/composerContextReferences";
import { resolveComposerChipRange } from "@t2code/shared/composerInlineTokens";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t2code/shared/assistantCitations";
import { AssistantCitationSheet } from "./AssistantCitationSheet";
import { ComposerEditor as NativeComposerEditor } from "../native/T2ComposerEditor";
import type { ComposerEditorProps as NativeComposerEditorProps } from "../native/T2ComposerEditor";
import {
  appendComposerDraftAttachments,
  composerContextImportsAtom,
  createComposerDraftContextHistory,
  cutComposerDraftImageIds,
  getComposerDraftAfterSelection,
  getComposerDraftSnapshot,
  insertComposerDraftContext,
  insertComposerDraftText,
  rememberComposerDraftSelection,
  setComposerDraftContext,
  setComposerDraftContextDraft,
  setComposerDraftSpaceIncludeChildPages,
  setComposerContextImporting,
  useComposerDraft,
  useComposerDraftResetGeneration,
} from "../state/use-composer-drafts";
import { importComposerContextClipboard } from "../lib/composerContextClipboard";
import { startComposerDraftOperation } from "../state/composerDraftOperations";
import { appAtomRegistry } from "../state/atom-registry";
import { queuedEditAttachmentIds } from "../state/queued-run-edit";
import { enrichedModelDetails, enrichedModelReference } from "../lib/enrichedLinkPresentation";
import { useModelMentions } from "../state/model-mentions";
import { mobilePreferencesAtom } from "../state/preferences";
import { useOpenThreadLink } from "../features/threads/useOpenThreadLink";
import { useLinkedEnvironments } from "../state/peerLinks";
import { ComposerContextSheet } from "./ComposerContextSheet";
import { composerContextEntry } from "../lib/composerSpaceContext";
import { AppText as Text } from "./ui/AppText";
import {
  assistantCitationDraftWithinLimit,
  composerDocumentAttachment,
  composerMentionPath,
  type ComposerDocumentAttachment,
} from "../lib/composerContext";

export type ComposerEditorProps = NativeComposerEditorProps & {
  readonly acceptPendingContextPaste?: boolean;
  readonly onContextPasteStart?: () => (success: boolean) => void;
  readonly draftKey?: string | null;
  readonly hidden?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly onOpenMention?: (path: string) => void;
  readonly onOpenAttachment?: (attachment: ComposerDocumentAttachment) => void;
  readonly chipsInert?: boolean;
  readonly onInertChipPress?: () => void;
};

export function ComposerEditor({
  acceptPendingContextPaste,
  onContextPasteStart,
  draftKey,
  hidden,
  environmentId,
  onOpenMention,
  onOpenAttachment,
  chipsInert,
  onInertChipPress,
  ...props
}: ComposerEditorProps) {
  const m = useMessages();
  const gt = useGT();
  const draft = useComposerDraft(draftKey ?? null);
  const readResetGeneration = useComposerDraftResetGeneration(draftKey ?? null);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const preferredEnterBehavior = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.composerEnterBehavior
    : undefined;
  const [historyOwner, setHistoryOwner] = useState(() => ({
    draftKey,
    history: createComposerDraftContextHistory(),
  }));
  if (historyOwner.draftKey !== draftKey)
    setHistoryOwner({ draftKey, history: createComposerDraftContextHistory() });
  const contextHistory = historyOwner.history;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- releases the attachment file leases held for native text undo when the history is replaced or unmounts
  useEffect(() => () => contextHistory.dispose(), [contextHistory]);
  const changeText = (text: string) => {
    const restored = contextHistory.restore(
      text,
      draftKey ? getComposerDraftSnapshot(draftKey) : draft,
    );
    props.onChangeText(text);
    if (draftKey) {
      setComposerDraftContext(draftKey, restored.context);
      setComposerDraftContextDraft(draftKey, restored.contextDraft);
      appendComposerDraftAttachments(draftKey, restored.attachments, { restore: true });
    }
  };
  const [opened, setOpened] = useState<{
    source: string;
    start: number;
    end: number;
    original: string;
    generation: number;
  } | null>(null);
  const selected = opened && opened.generation === readResetGeneration() ? opened : null;
  const linkedEnvironments = useLinkedEnvironments(environmentId ?? null);
  const models = useModelMentions(environmentId ?? draft.project?.environmentId, props.value);
  const contextImports = useAtomValue(composerContextImportsAtom);
  const importing = draftKey ? contextImports[draftKey] === true : false;
  const pasteContext = async (
    clipboard: Parameters<NonNullable<NativeComposerEditorProps["onPasteContext"]>>[0],
  ) => {
    if (
      !draftKey ||
      appAtomRegistry.get(composerContextImportsAtom)[draftKey] ||
      (props.readOnly && !acceptPendingContextPaste) ||
      props.editable === false
    )
      return;
    const insertion = { text: clipboard.value, ...clipboard.selection };
    const expectedDraft = getComposerDraftSnapshot(draftKey);
    const operation = startComposerDraftOperation(draftKey);
    const { signal } = operation;
    const finishPaste = onContextPasteStart?.();
    setComposerContextImporting(draftKey, true);
    const settled = await settlePromise(async () => {
      const retained = getComposerDraftAfterSelection(draftKey, insertion);
      const cutImageIds = cutComposerDraftImageIds(retained, environmentId);
      const result = await importComposerContextClipboard(
        clipboard,
        retained.attachments.length,
        signal,
        (retained.context?.records.length ?? 0) +
          (retained.contextDraft?.records.length ?? 0) +
          (retained.contextDraft?.selectors.length ?? 0),
        environmentId,
        linkedEnvironments,
        new Set([...queuedEditAttachmentIds(draftKey), ...cutImageIds.keys()]),
      );
      if (signal.aborted) return false;
      if (!result) {
        insertComposerDraftText(draftKey, clipboard.text, insertion);
        return true;
      }
      const records = result.context.records.map((record) => {
        const reused = "attachmentId" in record ? cutImageIds.get(record.attachmentId) : undefined;
        return reused ? { ...record, attachmentId: reused } : record;
      });
      if (
        !insertComposerDraftContext(
          draftKey,
          { ...result, context: { ...result.context, records } },
          insertion,
          result.contextDraft ? { expectedDraft, current: () => !signal.aborted } : undefined,
        )
      ) {
        Dialog.alert(
          gt`Could not paste context`,
          gt`Remove some attachments or context items from the draft, then paste again.`,
        );
        return false;
      }
      const warnings: string[] = [];
      if (result.failures.length > 0)
        warnings.push(
          gt`Some attachments could not be copied. Reconnect to the source environment and copy them again.`,
        );
      if (result.skippedThreads.length > 0)
        warnings.push(
          gt`${plural(
            { count: result.skippedThreads.length },
            {
              one: part`${{ titles: result.skippedThreads.map((title) => `"${title}"`).join(", ") }} is on another machine.`,
              other: part`${{ titles: result.skippedThreads.map((title) => `"${title}"`).join(", ") }} are on another machine.`,
            },
          )}`,
        );
      if (warnings.length > 0)
        Dialog.alert(
          gt`Some context is unavailable`,
          [...warnings, gt`Those references are marked unavailable.`].join("\n\n"),
        );
      return warnings.length === 0;
    });
    operation.finish();
    setComposerContextImporting(draftKey, false);
    finishPaste?.(!signal.aborted && AsyncResult.isSuccess(settled) && settled.value);
    if (AsyncResult.isFailure(settled) && !signal.aborted) {
      const error = squashAtomCommandFailure(settled);
      Dialog.alert(
        gt`Could not paste context`,
        error instanceof Error
          ? (errorDisplayMessage(error, m) ?? error.message)
          : gt`Try copying again.`,
      );
    }
  };
  const clipboardFragment =
    environmentId && (draft.context || draft.contextDraft)
      ? encodeComposerContextFragment({
          version: 1,
          source: { environmentId },
          selectors: draft.contextDraft?.selectors,
          records: [...(draft.context?.records ?? []), ...(draft.contextDraft?.records ?? [])].map(
            (record) => {
              if (!("attachmentId" in record)) return record;
              const attachment = draft.attachments.find(
                (entry) => entry.id === record.attachmentId,
              );
              return {
                ...record,
                attachmentId:
                  attachment?.uploadEnvironmentId === environmentId
                    ? (attachment.uploadedAttachmentId ?? record.attachmentId)
                    : record.attachmentId,
              };
            },
          ),
        })
      : "";
  const openThreadLink = useOpenThreadLink(environmentId ?? null);
  const selectedReference = selected
    ? collectComposerContextReferences(selected.source)[0]
    : undefined;
  const selectedCitation = selected
    ? collectAssistantCitations(selected.source)[0]?.citation
    : undefined;
  const selectedSkillName = selected?.source.match(/^\p{Sc}(.+)$/u)?.[1];
  const selectedSkill = selectedSkillName
    ? props.skills?.find((skill) => skill.name === selectedSkillName)
    : undefined;
  const selectedSkillPath =
    selectedSkill?.path && providerSkillHasFile({ path: selectedSkill.path })
      ? selectedSkill.path
      : undefined;
  const entry = selectedReference
    ? composerContextEntry(
        selectedReference.kind,
        selectedReference.contextId,
        draft.context,
        draft.contextDraft,
      )
    : undefined;
  const selector = entry && "selection" in entry ? entry : undefined;
  const record = entry && !("selection" in entry) ? entry : undefined;
  const liveRange = () => {
    if (!selected || selected.generation !== readResetGeneration()) return null;
    const current = draftKey ? getComposerDraftSnapshot(draftKey).text : props.value;
    return resolveComposerChipRange(selected.original, current, selected);
  };
  const removeSelected =
    props.readOnly || props.editable === false
      ? undefined
      : () => {
          const range = liveRange();
          if (range) {
            changeText(range.current.slice(0, range.start) + range.current.slice(range.end));
            props.onSelectionChange?.({ start: range.start, end: range.start });
          }
          setOpened(null);
        };
  const draftWithComment = (comment: string) => {
    const range = liveRange();
    if (!range || !selectedCitation) return null;
    const next = serializeAssistantCitation(
      withAssistantCitationComment(selectedCitation, comment),
    );
    const hasTrailingSpace = range.current[range.end] === " ";
    return {
      text: range.current.slice(0, range.start) + next + range.current.slice(range.end),
      cursor: range.start + next.length + (hasTrailingSpace ? 1 : 0),
    };
  };
  const commentSelectedCitation =
    props.readOnly || props.editable === false || !selectedCitation
      ? undefined
      : (comment: string) => {
          const updated = draftWithComment(comment);
          if (!updated) return;
          const { text, cursor } = updated;
          if (!assistantCitationDraftWithinLimit(text)) {
            Dialog.alert(
              gt`Could not update quote`,
              gt`This comment would make the message too long to send. Shorten the comment or draft.`,
            );
            return;
          }
          if (draftKey)
            rememberComposerDraftSelection(draftKey, text, { start: cursor, end: cursor });
          changeText(text);
        };
  return (
    <>
      {/* Reset revision history with the recreated iOS view without aborting context imports. */}
      <NativeComposerEditor
        key={hidden ? "hidden" : "visible"}
        {...props}
        models={models}
        enterBehavior={props.enterBehavior ?? preferredEnterBehavior}
        onChangeText={changeText}
        readResetGeneration={readResetGeneration}
        readOnly={props.readOnly || importing}
        onSubmit={importing ? undefined : props.onSubmit}
        clipboardFragment={clipboardFragment ?? undefined}
        onPasteContext={(clipboard) => void pasteContext(clipboard)}
        context={draft.context}
        contextDraft={draft.contextDraft}
        onContextPress={(selection) => {
          if (chipsInert) {
            onInertChipPress?.();
            return;
          }
          const path = composerMentionPath(selection.source, draft.context);
          if (path && onOpenMention) {
            onOpenMention(path);
            return;
          }
          const [secret] = pastedSecretReferenceFiles(selection.source);
          if (secret) {
            Dialog.alert(secret.name, secretRequestPrivacyNote({ delivery: "file" }, m));
            return;
          }
          const model = enrichedModelReference(selection.source, models);
          if (model) {
            Dialog.alert(model.label, enrichedModelDetails(model));
            return;
          }
          const document = composerDocumentAttachment(selection.source, draft.context);
          if (document && onOpenAttachment) {
            onOpenAttachment(document);
            return;
          }
          setOpened({ ...selection, original: props.value, generation: readResetGeneration() });
        }}
        onSelectionChange={(selection) => {
          if (draftKey)
            rememberComposerDraftSelection(
              draftKey,
              getComposerDraftSnapshot(draftKey).text,
              selection,
            );
          props.onSelectionChange?.(selection);
        }}
      />
      {importing ? (
        <Text className="py-2 text-xs text-foreground-muted">
          <T>Copying context…</T>
        </Text>
      ) : null}
      {selectedCitation ? (
        <AssistantCitationSheet
          citation={selectedCitation}
          onClose={() => setOpened(null)}
          onRemove={removeSelected}
          onCommentChange={commentSelectedCitation}
          canChangeComment={
            commentSelectedCitation
              ? (comment) => {
                  const updated = draftWithComment(comment);
                  return !updated || assistantCitationDraftWithinLimit(updated.text);
                }
              : undefined
          }
        />
      ) : null}
      {selected && (selectedReference || selectedSkill) ? (
        <ComposerContextSheet
          label={
            entry?.label ||
            (record && "title" in record ? record.title : selectedReference?.label) ||
            selectedSkill?.displayName ||
            selectedSkill?.name ||
            gt({ context: "agent skill" })`Skill`
          }
          selector={selector}
          sourceCurrent={() => {
            if (!draftKey) return !hidden;
            const current = getComposerDraftSnapshot(draftKey);
            return (
              !hidden &&
              current.text.slice(selected.start, selected.end) === selected.source &&
              (selectedReference
                ? composerContextEntry(
                    selectedReference.kind,
                    selectedReference.contextId,
                    current.context,
                    current.contextDraft,
                  ) === entry
                : false)
            );
          }}
          onIncludeChildPages={
            selector && draftKey && !hidden && !props.readOnly && props.editable !== false
              ? (include) => {
                  setComposerDraftSpaceIncludeChildPages(draftKey, selector, include);
                }
              : undefined
          }
          record={
            record ??
            (selectedSkill
              ? {
                  version: 1,
                  kind: "skill",
                  contextId: ComposerContextId.make("skill-preview"),
                  label: selectedSkill.name,
                  name: selectedSkill.name,
                }
              : undefined)
          }
          {...(selectedSkill?.description ? { skillDescription: selectedSkill.description } : {})}
          {...(selectedSkillPath && onOpenMention
            ? {
                onOpenSkill: () => {
                  setOpened(null);
                  onOpenMention(selectedSkillPath);
                },
              }
            : {})}
          onOpenThread={(thread) => {
            setOpened(null);
            openThreadLink(thread);
          }}
          environmentId={environmentId ?? draft.project?.environmentId}
          projectId={draft.project?.projectId}
          records={draft.context?.records}
          attachments={draft.attachments}
          onClose={() => setOpened(null)}
          onRemove={removeSelected}
        />
      ) : null}
    </>
  );
}
export type {
  ComposerEditorHandle,
  ComposerEditorSelection,
  ComposerTextPaste,
} from "../native/T2ComposerEditor";
