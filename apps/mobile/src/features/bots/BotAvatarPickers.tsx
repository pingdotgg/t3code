import type { BotAvatar as BotAvatarValue } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { BotAvatar } from "./BotAvatar";
import {
  BOT_AVATAR_COLOR_HEX,
  BOT_AVATAR_SHAPES,
  BOT_AVATAR_SWATCHES,
  botAvatarWithCover,
} from "./bot-avatar.logic";

export function BotFacePicker(props: {
  readonly avatar: BotAvatarValue;
  readonly onChange: (avatar: BotAvatarValue) => void;
}) {
  const m = useMessages();
  return (
    <View className="flex-row flex-wrap gap-2">
      {BOT_AVATAR_SHAPES.map((option) => {
        const selected = props.avatar.shape === option.shape;
        return (
          <Pressable
            key={option.shape}
            accessibilityRole="radio"
            accessibilityLabel={m(option.label)}
            accessibilityState={{ selected }}
            onPress={() => props.onChange({ ...props.avatar, shape: option.shape })}
            className={`w-[30%] grow items-center gap-1.5 rounded-2xl border-continuous py-3 active:opacity-70 ${
              selected ? "border-2 border-primary bg-subtle" : "border border-border-subtle"
            }`}
          >
            <BotAvatar avatar={{ ...props.avatar, shape: option.shape }} size={40} />
            <Text className="text-xs text-foreground-muted">{m(option.label)}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function BotColorPicker(props: {
  readonly avatar: BotAvatarValue;
  readonly onChange: (avatar: BotAvatarValue) => void;
}) {
  const m = useMessages();
  return (
    <View className="flex-row flex-wrap gap-3 px-1">
      {BOT_AVATAR_SWATCHES.map((swatch) => {
        const selected = props.avatar.coverColor === swatch.color;
        return (
          <Pressable
            key={swatch.color}
            accessibilityRole="radio"
            accessibilityLabel={m(swatch.label)}
            accessibilityState={{ selected }}
            hitSlop={4}
            onPress={() => props.onChange(botAvatarWithCover(props.avatar, swatch.color))}
            className={`size-9 items-center justify-center rounded-full ${
              selected ? "border-2 border-foreground" : ""
            }`}
          >
            <View
              className="size-7 rounded-full"
              style={{ backgroundColor: BOT_AVATAR_COLOR_HEX[swatch.color] }}
            />
          </Pressable>
        );
      })}
    </View>
  );
}
