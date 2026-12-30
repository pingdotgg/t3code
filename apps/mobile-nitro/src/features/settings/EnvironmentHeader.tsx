import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  environmentDraftAtom,
  iconPickerAnchor,
  iconPickerAtom,
  renamingAtom,
} from "@t3tools/client-runtime/environment-editing";
import { resolveEnvironmentNameEdit } from "@t3tools/client-runtime/environment-identity";
import { environmentPageLine } from "@t3tools/client-runtime/environment-page";
import type { EnvironmentTone } from "@t3tools/client-runtime/environment-page";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import {
  Text,
  TextInput,
  type TextInputChange,
  type TextInputEdit,
  type TextInputRef,
  View,
  type ViewRef,
} from "nitro-ui-renderer";
import { useCallback, useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { startRenaming } from "./environmentActions.ts";
import { useEnvironmentPage } from "./environmentPage.ts";

export function toneColor(theme: Theme, tone: EnvironmentTone): string {
  switch (tone) {
    case "good":
      return theme.online;
    case "danger":
      return theme.danger;
    case "warning":
      return theme.warningForeground;
    case "muted":
      return theme.muted;
  }
}

const NAME_TEXT = { fontSize: 26, fontWeight: "bold", textAlign: "center" } as const;
const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;
const ICON_LAYER = { ...FILL, alignItems: "center", justifyContent: "center" } as const;

/**
 * The machine on top of its page: its icon and name, both changed right where they are. It is as
 * high in every state, so nothing under it moves.
 */
export function EnvironmentHeader() {
  return (
    <View layout={{ alignItems: "center", gap: 4, paddingTop: 8 }}>
      <MachineIcon />
      <Name />
      <StatusLine />
    </View>
  );
}

function MachineIcon() {
  const m = useMessages();
  const theme = useTheme();
  const { presentation, access, pageRef } = useEnvironmentPage();
  const { entry, serverConfig } = presentation;
  const { environmentId, label } = entry.target;
  const picking = useAtomValue(iconPickerAtom(environmentId)) !== null;
  const tile = useRef<ViewRef | null>(null);
  const press = () => {
    const icon = tile.current?.getFrameInWindow();
    const page = pageRef.current?.getFrameInWindow();
    if (icon === undefined || page === undefined) return;
    dismissKeyboard();
    const draft = environmentDraftAtom(environmentId, "name");
    // Only a name that was changed is worth coming back to.
    if (appAtomRegistry.get(draft) === label) appAtomRegistry.set(draft, null);
    appAtomRegistry.set(iconPickerAtom(environmentId), iconPickerAnchor(icon, page));
  };
  const tileProps = {
    ref: tile,
    layout: { width: 72, height: 72 },
    style: {
      background: picking ? theme.iconTile : theme.groupedCard,
      cornerRadius: 18,
      opacity: entry.enabled ? 1 : 0.5,
    },
  } as const;
  const icon = (
    <>
      <View layout={ICON_LAYER}>
        <Icon
          name={MACHINE_SYMBOLS[resolveEnvironmentMachineKind(serverConfig)]}
          size={34}
          color={theme.foreground}
        />
      </View>
      {/* Android decodes an icon for each pixel size it is drawn in, and shows nothing until then.
          Drawn here while one is picked, the new icon is ready when it takes the old one's place. */}
      {picking
        ? Object.values(MACHINE_SYMBOLS).map((name) => (
            <View key={name} layout={ICON_LAYER} style={{ opacity: 0 }}>
              <Icon name={name} size={34} color={theme.foreground} />
            </View>
          ))
        : null}
      {access.canRename || access.canChangeIcon ? (
        <View
          layout={{
            position: "absolute",
            right: -4,
            bottom: -6,
            width: 26,
            height: 26,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{ background: theme.iconTile, cornerRadius: 13 }}
        >
          <Icon name="pencil" size={13} color={theme.foreground} />
        </View>
      ) : null}
    </>
  );
  return (
    <View layout={{ width: 80, height: 78, alignItems: "center" }}>
      {access.canChangeIcon ? (
        // The tile itself, since the press effect takes the shape of what is pressed.
        <Pressable {...tileProps} onPress={press} accessibilityTitle={m(msg("Change icon"))}>
          {icon}
        </Pressable>
      ) : (
        <View {...tileProps}>{icon}</View>
      )}
    </View>
  );
}

/** The drawn name keeps its place under the field, so both are as high and wide. */
function Name() {
  const m = useMessages();
  const theme = useTheme();
  const { presentation, access } = useEnvironmentPage();
  const { environmentId, label } = presentation.entry.target;
  const renaming = useAtomValue(renamingAtom(environmentId)) && access.canRename;
  return (
    <View layout={{ alignSelf: "stretch" }}>
      <Pressable
        disabled={renaming || !access.canRename}
        onPress={() => startRenaming(environmentId)}
        {...(access.canRename && !renaming
          ? { accessibilityTitle: m(msg`Rename ${{ environment: label }}`) }
          : {})}
        layout={{
          minHeight: 46,
          justifyContent: "center",
          marginLeft: 16,
          marginRight: 16,
          paddingLeft: 12,
          paddingRight: 12,
        }}
        style={{ cornerRadius: 14 }}
      >
        <Text
          {...NAME_TEXT}
          color={theme.foreground}
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{ opacity: renaming ? 0 : 1 }}
        >
          {label}
        </Text>
      </Pressable>
      {renaming ? <NameField environmentId={environmentId} /> : null}
    </View>
  );
}

function NameField({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const theme = useTheme();
  const [name, setName] = useAtom(environmentDraftAtom(environmentId, "name"));
  const inputRef = useRef<TextInputRef | null>(null);
  const selectionRef = useRef<{
    readonly text: string;
    readonly selection: { readonly start: number; readonly end: number };
  } | null>(null);
  useLayoutEffect(() => {
    const view = inputRef.current;
    if (view === null) return;
    view.focus();
    const range = view.selectedTextRange;
    selectionRef.current = range === undefined ? null : { text: view.text, selection: range };
  }, []);
  const trackSelection = useCallback((change: TextInputChange) => {
    if (change.markedTextRange !== undefined) return;
    selectionRef.current =
      change.selectedTextRange === undefined
        ? null
        : { text: change.text, selection: change.selectedTextRange };
  }, []);
  const handleBeforeTextChange = useCallback((edit: TextInputEdit) => {
    const cached =
      selectionRef.current?.text === edit.text ? selectionRef.current.selection : undefined;
    const selection =
      edit.replacement !== undefined ? (inputRef.current?.selectedTextRange ?? cached) : cached;
    return resolveEnvironmentNameEdit(selection === undefined ? edit : { ...edit, selection });
  }, []);
  return (
    <View
      layout={{ ...FILL, left: 16, right: 16, paddingLeft: 12, paddingRight: 12 }}
      style={{ background: theme.groupedCard, cornerRadius: 14 }}
    >
      <TextInput
        {...NAME_TEXT}
        ref={inputRef}
        defaultValue={name ?? ""}
        // An empty name gives the environment its machine's name back.
        placeholder={m(msg("Machine name"))}
        onBeforeTextChange={handleBeforeTextChange}
        onTextChanged={(change) => {
          trackSelection(change);
          setName(change.text);
        }}
        onSelectionChanged={trackSelection}
        layout={{ height: "100%" }}
      />
    </View>
  );
}

/** Counts down to the next try by itself, so a second passing draws only this line. */
function StatusLine() {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles()("footnote");
  const { presentation, access, state } = useEnvironmentPage();
  const { entry } = presentation;
  const focused = useIsFocused();
  const { retryAt } = state;
  const waiting = entry.enabled && !access.connected && retryAt !== null;
  const retryInSeconds = useSecondClock(waiting && focused, (nowMs) =>
    retryAt === null || nowMs === 0 ? 0 : Math.ceil((retryAt - nowMs) / 1000),
  );
  const line = environmentPageLine(presentation, access.route, waiting ? retryInSeconds : null, m);
  return (
    <Text
      fontSize={size}
      // Fixed, since a fallback font for some letters would make the line higher.
      lineHeight={Math.round(size * 1.4)}
      color={toneColor(theme, line.tone)}
      numberOfLines={1}
      ellipsizeMode="tail"
    >
      {line.text}
    </Text>
  );
}
