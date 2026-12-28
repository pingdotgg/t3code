import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function ProfileSectionHeader(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <>
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.muted}
        layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 32, paddingBottom: 16 }}
      >
        {props.children.toUpperCase()}
      </Text>
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
    </>
  );
}

export function ProfileCell(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingLeft: 24,
          paddingRight: 24,
          paddingTop: 16,
          paddingBottom: 16,
        }}
      >
        {props.children}
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
    </View>
  );
}

export function ProfileRow(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly accessory?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <ProfileCell>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.foreground} numberOfLines={1} iosRenderer="label">
          {props.title}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={2}>
          {props.subtitle}
        </Text>
      </View>
      {props.accessory}
    </ProfileCell>
  );
}

export function ProfileButtonRow(props: {
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      <ProfileCell>
        <Text
          fontSize={16}
          fontWeight="semibold"
          color={props.destructive ? theme.danger : theme.foreground}
        >
          {props.label}
        </Text>
      </ProfileCell>
    </Pressable>
  );
}
