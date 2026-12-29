import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  editedThreadGroup,
  groupIconNames,
  groupIconSvg,
  groupIconColorLabels,
} from "@t3tools/client-runtime/thread-group-editor";
import { threadGroupBreadcrumb } from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ProjectIconColor, type ProjectIconOverride } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SvgXml } from "react-native-svg";

import { ProjectIconGlyphView } from "../../components/ProjectFavicon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { mobilePreferencesAtom } from "../../state/preferences";
import { THREAD_LIST_GROUP_INSETS } from "./thread-list-row-appearance";
import { editThreadGroup, threadGroupDraft, threadGroupParentChoices } from "./threadGroupActions";

export function ThreadGroupTint(props: {
  readonly color: ProjectIconColor;
  readonly heading?: boolean;
  readonly end: boolean;
}) {
  const { colorScheme } = useControlTheme();
  const enabled = useAtomValue(
    mobilePreferencesAtom,
    (prefs) => AsyncResult.isSuccess(prefs) && prefs.value.sidebarThreadGroupTint === true,
  );
  return enabled ? (
    <View
      pointerEvents="none"
      className="absolute inset-y-0"
      style={{
        opacity: colorScheme === "dark" ? 0.1 : 0.08,
        left: 8 - THREAD_LIST_GROUP_INSETS.marginLeft,
        right: props.heading ? 8 : 8 - THREAD_LIST_GROUP_INSETS.marginLeft,
        backgroundColor: PROJECT_ICON_COLORS[props.color],
        borderTopLeftRadius: props.heading ? 10 : 0,
        borderTopRightRadius: props.heading ? 10 : 0,
        borderBottomLeftRadius: props.end ? 10 : 0,
        borderBottomRightRadius: props.end ? 10 : 0,
      }}
    />
  ) : null;
}

export function ThreadGroupIcon({ icon, size }: { icon: ProjectIconOverride; size: number }) {
  return icon.kind === "lucide" ? (
    <SvgXml xml={groupIconSvg(icon)} width={size} height={size} />
  ) : (
    <ProjectIconGlyphView glyph={icon} size={size} />
  );
}

export function ThreadGroupEditSheet({ route }: StaticScreenProps<ThreadGroup>) {
  const group = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState(() => threadGroupDraft(group));
  const [parentOptions] = useState(() => threadGroupParentChoices(group.id));
  const [parentPickerOpen, setParentPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const next = editedThreadGroup(draft);
  const parentLabel = draft.parentGroup
    ? threadGroupBreadcrumb(draft.parentGroup)
    : gt`None (top-level)`;
  const modes = [
    { value: "lucide", label: gt`Icon` },
    { value: "emoji", label: gt`Emoji` },
    { value: "monogram", label: gt`Monogram` },
  ] as const;
  const field = draft.mode === "emoji" ? "emoji" : "letters";
  const inputLabel =
    draft.mode === "lucide" ? gt`Search` : draft.mode === "emoji" ? gt`Emoji` : gt`Letters`;
  const inputStyle = "min-h-12 rounded-xl bg-subtle px-4 text-base";
  const names = draft.mode === "lucide" ? groupIconNames(search) : [];
  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={gt`Edit group`}
          onCancel={() => navigation.goBack()}
          confirm={{
            label: gt`Save`,
            disabled: !next,
            onPress: () => {
              if (!next) return;
              editThreadGroup(draft, m);
              navigation.goBack();
            },
          }}
        />
      }
      footer={
        draft.mode !== "lucide" || draft.iconName ? (
          <Button
            fullWidth
            tone="text"
            label={gt`Remove icon`}
            onPress={() => setDraft({ ...draft, mode: "lucide", iconName: undefined })}
          />
        ) : null
      }
    >
      <View className="flex-row items-center gap-3">
        {next?.icon ? <ThreadGroupIcon icon={next.icon} size={28} /> : null}
        <AppTextInput
          className={`${inputStyle} flex-1`}
          accessibilityLabel={gt`Group name`}
          placeholder={gt`Group name`}
          maxLength={80}
          value={draft.name}
          onChangeText={(name) => setDraft({ ...draft, name })}
        />
      </View>
      {parentOptions.length > 0 || draft.parentGroup !== null ? (
        <View className="gap-1.5">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Parent group: ${{ parent: parentLabel }}`}
            accessibilityState={{ expanded: parentPickerOpen }}
            className="min-h-12 flex-row items-center justify-between rounded-xl bg-subtle px-4"
            onPress={() => setParentPickerOpen((open) => !open)}
          >
            <AppText className="text-sm text-foreground-muted">{gt`Parent group`}</AppText>
            <View className="ml-3 flex-1 flex-row items-center justify-end gap-1.5">
              <AppText className="flex-shrink text-right text-sm text-foreground" numberOfLines={1}>
                {parentLabel}
              </AppText>
              <SymbolView
                name={parentPickerOpen ? "chevron.up" : "chevron.down"}
                size={14}
                tintColorClassName="accent-icon"
              />
            </View>
          </Pressable>
          {parentPickerOpen ? (
            <ScrollView
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              className="max-h-52 rounded-xl bg-subtle p-1"
            >
              <Pressable
                accessibilityRole="radio"
                accessibilityLabel={gt`None (top-level)`}
                accessibilityState={{ checked: draft.parentGroup === null }}
                className="min-h-11 flex-row items-center justify-between rounded-lg px-3"
                onPress={() => {
                  setDraft({ ...draft, parentGroup: null });
                  setParentPickerOpen(false);
                }}
              >
                <AppText className="flex-1 text-sm text-foreground" numberOfLines={1}>
                  {gt`None (top-level)`}
                </AppText>
                {draft.parentGroup === null ? (
                  <SymbolView
                    name="checkmark"
                    size={16}
                    tintColorClassName="accent-icon"
                    weight="semibold"
                  />
                ) : null}
              </Pressable>
              {parentOptions.map((option) => {
                const selected = draft.parentGroup?.id === option.id;
                return (
                  <Pressable
                    key={option.id}
                    accessibilityRole="radio"
                    accessibilityLabel={option.breadcrumb}
                    accessibilityState={{ checked: selected }}
                    className="min-h-11 flex-row items-center gap-2 rounded-lg px-3"
                    onPress={() => {
                      setDraft({ ...draft, parentGroup: option.group });
                      setParentPickerOpen(false);
                    }}
                  >
                    {option.group.icon ? (
                      <ThreadGroupIcon icon={option.group.icon} size={16} />
                    ) : null}
                    <AppText className="flex-1 text-sm text-foreground" numberOfLines={1}>
                      {option.breadcrumb}
                    </AppText>
                    {selected ? (
                      <SymbolView
                        name="checkmark"
                        size={16}
                        tintColorClassName="accent-icon"
                        weight="semibold"
                      />
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
        </View>
      ) : null}
      <SegmentedControl
        options={modes}
        selected={draft.mode}
        onSelect={(mode) => setDraft({ ...draft, mode })}
      />
      <AppTextInput
        key={draft.mode}
        className={inputStyle}
        autoCorrect={false}
        autoCapitalize="none"
        accessibilityLabel={inputLabel}
        placeholder={inputLabel}
        value={draft.mode === "lucide" ? search : draft[field]}
        onChangeText={(value) =>
          draft.mode === "lucide" ? setSearch(value) : setDraft({ ...draft, [field]: value })
        }
      />
      {draft.mode !== "emoji" ? (
        <View className="flex-row flex-wrap">
          {ProjectIconColor.literals.map((color) => (
            <Pressable
              key={color}
              accessibilityRole="button"
              accessibilityLabel={m(groupIconColorLabels[color])}
              accessibilityState={{ selected: draft.color === color }}
              className="size-[44px] items-center justify-center"
              onPress={() =>
                setDraft({ ...draft, color, iconName: draft.iconName ?? "folder-code" })
              }
            >
              <View
                className="size-8 items-center justify-center rounded-full"
                style={{
                  borderColor: PROJECT_ICON_COLORS[color],
                  borderWidth: draft.color === color ? 2 : 0,
                }}
              >
                <View
                  className="size-6 rounded-full"
                  style={{ backgroundColor: PROJECT_ICON_COLORS[color] }}
                />
              </View>
            </Pressable>
          ))}
        </View>
      ) : null}
      {draft.mode === "lucide" ? (
        <View className="flex-row flex-wrap">
          {names.length === 0 ? (
            <AppText className="text-sm text-foreground-muted">{gt`No results`}</AppText>
          ) : null}
          {names.map((name) => (
            <Pressable
              key={name}
              accessibilityRole="button"
              accessibilityLabel={name}
              accessibilityState={{ selected: draft.iconName === name }}
              className={
                draft.iconName === name
                  ? "size-[44px] items-center justify-center rounded-xl bg-subtle"
                  : "size-[44px] items-center justify-center"
              }
              onPress={() => setDraft({ ...draft, iconName: name })}
            >
              <ThreadGroupIcon icon={{ kind: "lucide", name, color: draft.color }} size={22} />
            </Pressable>
          ))}
        </View>
      ) : null}
    </FitSheet>
  );
}
