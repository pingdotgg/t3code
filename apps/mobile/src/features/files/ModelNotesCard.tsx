import {
  MODEL_NOTE_MAX_CHARS,
  parseModelNotes,
} from "@t3tools/client-runtime/model-preview/annotations";
import type { PreviewAnnotationContextRecord } from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react-native";
import { useEffect, useRef } from "react";
import { Image, Pressable, ScrollView, View, type TextInputInstance } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import type { DraftComposerImageAttachment } from "../../lib/composerImages";
import { useComposerDraft } from "../../state/use-composer-drafts";
import { draftModelNotesByAnnotation, editModelNote, removeModelAnnotation } from "./modelNotes";

// About four note rows; longer lists scroll so the viewport, dock and send stay in reach.
const NOTES_MAX_HEIGHT = 128;

function PinBadge(props: { readonly number: number; readonly stale: boolean }) {
  return (
    <View
      className={cn(
        "size-[18px] items-center justify-center rounded-full",
        props.stale ? "border border-dashed border-foreground-muted" : "bg-primary",
      )}
    >
      <Text
        className={cn(
          "text-[11px] font-medium",
          props.stale ? "text-foreground-muted" : "text-primary-foreground",
        )}
      >
        {props.number}
      </Text>
    </View>
  );
}

/**
 * A model capture in a composer draft: its chip, then one editable numbered line per pin. An
 * annotation whose pins the draft no longer holds shows its sent lines as plain text.
 */
export function ModelNotesCard(props: {
  readonly draftKey: string;
  readonly record: PreviewAnnotationContextRecord;
  readonly screenshot: DraftComposerImageAttachment | null;
  readonly disabled?: boolean;
  /** The note whose line takes focus, such as a pin just placed. */
  readonly focusNoteId?: string | null;
  /** Removes a pin; the viewer passes one that also retakes the capture. */
  readonly onRemoveNote?: (noteId: string) => void;
}) {
  const gt = useGT();
  const draft = useComposerDraft(props.draftKey);
  const editable = draftModelNotesByAnnotation(draft, props.record.annotationId);
  const notes = editable
    ? editable.notes.map((note) => ({ ...note, editId: note.id }))
    : (parseModelNotes(props.record.comment) ?? []).map((note) => ({ ...note, editId: null }));
  const removeNote = (noteId: string) => {
    if (props.onRemoveNote) props.onRemoveNote(noteId);
    else editModelNote(props.draftKey, props.record.annotationId, noteId, null);
  };
  const inputs = useRef(new Map<string, TextInputInstance>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the native caret to the note of the pin the viewport selected
  useEffect(() => {
    if (props.focusNoteId) inputs.current.get(props.focusNoteId)?.focus();
  }, [props.focusNoteId]);
  const name = props.record.pageTitle ?? props.record.label;
  return (
    <View className="gap-2">
      <View className="h-10 max-w-[197px] flex-row items-center gap-2 self-start rounded-xl bg-grouped-card py-1 pe-2.5 ps-1">
        <View className="h-8 w-11 overflow-hidden rounded-lg border border-border">
          {props.screenshot ? (
            <Image
              source={{ uri: props.screenshot.previewUri }}
              resizeMode="contain"
              className="size-full"
              accessibilityIgnoresInvertColors
            />
          ) : null}
        </View>
        <View className="min-w-0 flex-1">
          <Text numberOfLines={1} className="text-xs font-medium">
            {name}
          </Text>
          <Text numberOfLines={1} className="text-xs text-foreground-muted">
            {notes.length === 0
              ? gt`View`
              : gt`View · ${plural(
                  { count: notes.length },
                  {
                    one: part`${{ count: notes.length }} pin`,
                    other: part`${{ count: notes.length }} pins`,
                  },
                )}`}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Remove 3D capture`}
          disabled={props.disabled}
          hitSlop={8}
          onPress={() => removeModelAnnotation(props.draftKey, props.record.annotationId)}
        >
          <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      </View>
      <ScrollView
        style={{ maxHeight: NOTES_MAX_HEIGHT }}
        contentContainerClassName="gap-2"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
      >
        {notes.map((note) => (
          <View key={note.number} className="min-h-6 flex-row items-center gap-2">
            <PinBadge number={note.number} stale={note.stale} />
            {editable && note.editId !== null && !note.stale ? (
              <AppTextInput
                ref={(input) => {
                  if (input) inputs.current.set(note.editId, input);
                  else inputs.current.delete(note.editId);
                }}
                accessibilityLabel={gt`Note ${{ number: note.number }}`}
                className="min-w-0 flex-1 py-0 text-sm text-foreground"
                editable={!props.disabled}
                autoFocus={props.focusNoteId === note.editId}
                maxLength={MODEL_NOTE_MAX_CHARS}
                placeholder={gt`Add a note`}
                placeholderTextColorClassName="accent-placeholder"
                value={note.text}
                onChangeText={(text) =>
                  editModelNote(props.draftKey, props.record.annotationId, note.editId, text)
                }
                onEndEditing={() => {
                  // A pin with no note says nothing; leaving its line empty takes it away.
                  if (note.text.trim() === "") removeNote(note.editId);
                }}
              />
            ) : (
              <Text
                numberOfLines={1}
                className={cn("min-w-0 flex-1 text-sm", note.stale && "text-foreground-muted")}
              >
                {note.text}
              </Text>
            )}
            {note.stale ? (
              <Text className="text-xs font-medium text-warning-foreground">
                <T>Stale</T>
              </Text>
            ) : null}
            {note.editId !== null && note.stale ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove note ${{ number: note.number }}`}
                disabled={props.disabled}
                hitSlop={8}
                onPress={() => {
                  if (note.editId !== null) removeNote(note.editId);
                }}
              >
                <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground-muted" />
              </Pressable>
            ) : null}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}
