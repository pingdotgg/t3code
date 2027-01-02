import { useAtom, useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  environmentDraftAtom,
  iconPickerAnchor,
  iconPickerAtom,
  renamingAtom,
} from "@t3tools/client-runtime/environment-editing";
import {
  resolveEnvironmentNameEdit,
  trackNameSelection,
} from "@t3tools/client-runtime/environment-identity";
import { environmentPageLine } from "@t3tools/client-runtime/environment-page";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { type RefObject, useRef } from "react";
import { Keyboard, Pressable, View, type ViewInstance } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput, PLAIN_INPUT_LINE_STYLE } from "../../components/ui/AppText";
import { ROW_TONE_CLASS_NAMES } from "../../components/ui/ListRowLayout";
import { useNowSecondMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import type { useConnectionDiagnosis } from "../connection/ConnectionDiagnosisDetails";
import { startRenaming, type useEnvironmentAccess } from "./environmentActions";

interface HeaderProps {
  readonly presentation: EnvironmentPresentation;
  readonly access: ReturnType<typeof useEnvironmentAccess>;
  /** When the next try to connect is due, while one is. */
  readonly retryAt: ReturnType<typeof useConnectionDiagnosis>["state"]["retryAt"];
  readonly saving: boolean;
  readonly onSubmitName: () => void;
  /** What the icon picker is placed in. */
  readonly pageRef: RefObject<ViewInstance | null>;
}

/**
 * The machine on top of its page: its icon and name, both changed right where they are. It is as
 * high in every state, so nothing under it moves.
 */
export function EnvironmentHeader(props: HeaderProps) {
  return (
    <View className="items-center gap-1 pt-2">
      <MachineIcon {...props} />
      <Name {...props} />
      <StatusLine {...props} />
    </View>
  );
}

function MachineIcon({ presentation, access, pageRef }: HeaderProps) {
  const gt = useGT();
  const { entry, serverConfig } = presentation;
  const { environmentId, label } = entry.target;
  const picking = useAtomValue(iconPickerAtom(environmentId)) !== null;
  const tile = useRef<ViewInstance>(null);
  const press = () => {
    Keyboard.dismiss();
    const draft = environmentDraftAtom(environmentId, "name");
    // Only a name that was changed is worth coming back to.
    if (appAtomRegistry.get(draft) === label) appAtomRegistry.set(draft, null);
    tile.current?.measureInWindow((x, y, width, height) => {
      pageRef.current?.measureInWindow((pageX, pageY, pageWidth, pageHeight) => {
        appAtomRegistry.set(
          iconPickerAtom(environmentId),
          iconPickerAnchor(
            { x, y, width, height },
            { x: pageX, y: pageY, width: pageWidth, height: pageHeight },
          ),
        );
      });
    });
  };
  return (
    <Pressable
      accessible={access.canChangeIcon}
      accessibilityRole="button"
      accessibilityLabel={gt`Change icon`}
      disabled={!access.canChangeIcon}
      onPress={press}
      className="h-[78px] w-20 items-center active:opacity-70"
    >
      <View
        ref={tile}
        collapsable={false}
        className={cn(
          "size-[72px] items-center justify-center rounded-[18px] border-continuous",
          picking ? "bg-icon-tile" : "bg-grouped-card",
          !entry.enabled && "opacity-50",
        )}
      >
        <EnvironmentMachineSymbol
          kind={resolveEnvironmentMachineKind(serverConfig)}
          size={34}
          tintColorClassName="accent-foreground"
        />
      </View>
      {access.canRename || access.canChangeIcon ? (
        <View className="absolute bottom-0 right-0 size-[26px] items-center justify-center rounded-full bg-icon-tile">
          <SymbolView
            name="pencil"
            size={13}
            tintColorClassName="accent-foreground"
            type="monochrome"
          />
        </View>
      ) : null}
    </Pressable>
  );
}

const NAME_CLASS_NAME = "text-center text-2xl font-t3-bold text-foreground";

/** The drawn name keeps its place under the field, so both are as high and wide. */
function Name({ presentation, access, saving, onSubmitName }: HeaderProps) {
  const gt = useGT();
  const { environmentId, label } = presentation.entry.target;
  const renaming = useAtomValue(renamingAtom(environmentId)) && access.canRename;
  return (
    <View className="self-stretch">
      <Pressable
        accessible={!renaming}
        accessibilityRole={access.canRename ? "button" : "header"}
        accessibilityLabel={access.canRename ? gt`Rename ${{ environment: label }}` : label}
        disabled={renaming || !access.canRename}
        onPress={() => startRenaming(environmentId)}
        className="mx-4 min-h-[46px] justify-center px-3 active:opacity-70"
      >
        <Text
          className={cn(NAME_CLASS_NAME, renaming && "opacity-0")}
          style={PLAIN_INPUT_LINE_STYLE}
          numberOfLines={1}
        >
          {label}
        </Text>
      </Pressable>
      {renaming ? (
        <NameField environmentId={environmentId} saving={saving} onSubmit={onSubmitName} />
      ) : null}
    </View>
  );
}

function NameField(props: {
  readonly environmentId: EnvironmentId;
  readonly saving: boolean;
  readonly onSubmit: () => void;
}) {
  const gt = useGT();
  const draft = environmentDraftAtom(props.environmentId, "name");
  const [name, setName] = useAtom(draft);
  const beforeEdit = useRef<ReturnType<typeof trackNameSelection> | null>(null);
  return (
    <AppTextInput
      autoFocus
      accessibilityLabel={gt`Name`}
      value={name ?? ""}
      // An empty name gives the environment its machine's name back.
      placeholder={gt`Machine name`}
      editable={!props.saving}
      returnKeyType="done"
      onSelectionChange={({ nativeEvent }) => {
        beforeEdit.current = trackNameSelection(beforeEdit.current, nativeEvent.selection);
      }}
      onChange={({ nativeEvent: { text: proposedText, selection } }) => {
        const selectionBefore = beforeEdit.current;
        beforeEdit.current = null;
        // Edits can arrive faster than renders, so the text before this one is the atom's.
        const text = appAtomRegistry.get(draft);
        if (text === null) return;
        const hint = selection && { afterCaret: proposedText.length - selection.end };
        setName(resolveEnvironmentNameEdit({ text, proposedText, selectionBefore, ...hint }));
      }}
      onSubmitEditing={props.onSubmit}
      className={cn(
        NAME_CLASS_NAME,
        "absolute inset-y-0 left-4 right-4 min-h-0 rounded-[14px] border-0 bg-grouped-card px-3 py-0",
      )}
      style={PLAIN_INPUT_LINE_STYLE}
    />
  );
}

/** Counts down to the next try by itself, so a second passing draws only this line. */
function StatusLine({ presentation, access, retryAt }: HeaderProps) {
  const m = useMessages();
  const { entry } = presentation;
  const waiting = entry.enabled && !access.connected && retryAt !== null;
  const nowMs = useNowSecondMs(waiting);
  const line = environmentPageLine(
    presentation,
    access.route,
    waiting ? Math.ceil((retryAt - nowMs) / 1000) : null,
    m,
  );
  return (
    <Text
      textRole="footnote"
      numberOfLines={1}
      className={cn("max-w-full text-center", ROW_TONE_CLASS_NAMES[line.tone])}
    >
      {line.text}
    </Text>
  );
}
