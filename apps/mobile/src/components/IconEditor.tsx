import {
  groupIconColorLabels,
  groupIconNames,
  type IconDraft,
} from "@t3tools/client-runtime/thread-group-editor";
import { ProjectIconColor } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { ProjectIconView } from "./ProjectFavicon";
import { AppText, AppTextInput } from "./ui/AppText";
import { SegmentedControl } from "./ui/SegmentedControl";

export const ICON_EDITOR_INPUT = "min-h-12 rounded-xl bg-subtle px-4 text-base";

/** Picks an icon with a color, an emoji or up to two letters. */
export function IconEditor(props: {
  readonly draft: IconDraft;
  readonly onChange: (draft: IconDraft) => void;
}) {
  const { draft, onChange } = props;
  const gt = useGT();
  const m = useMessages();
  const [search, setSearch] = useState("");
  const modes = [
    { value: "lucide", label: gt`Icon` },
    { value: "emoji", label: gt`Emoji` },
    { value: "monogram", label: gt`Monogram` },
  ] as const;
  const field = draft.mode === "emoji" ? "emoji" : "letters";
  const inputLabel =
    draft.mode === "lucide" ? gt`Search` : draft.mode === "emoji" ? gt`Emoji` : gt`Letters`;
  const names = draft.mode === "lucide" ? groupIconNames(search) : [];
  return (
    <>
      <SegmentedControl
        options={modes}
        selected={draft.mode}
        onSelect={(mode) => onChange({ ...draft, mode })}
      />
      <AppTextInput
        key={draft.mode}
        className={ICON_EDITOR_INPUT}
        autoCorrect={false}
        autoCapitalize="none"
        accessibilityLabel={inputLabel}
        placeholder={inputLabel}
        value={draft.mode === "lucide" ? search : draft[field]}
        onChangeText={(value) =>
          draft.mode === "lucide" ? setSearch(value) : onChange({ ...draft, [field]: value })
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
                onChange({ ...draft, color, iconName: draft.iconName ?? "folder-code" })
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
              onPress={() => onChange({ ...draft, iconName: name })}
            >
              <ProjectIconView icon={{ kind: "lucide", name, color: draft.color }} size={22} />
            </Pressable>
          ))}
        </View>
      ) : null}
    </>
  );
}
