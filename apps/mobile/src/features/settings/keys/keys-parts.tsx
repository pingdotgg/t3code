import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";

/** A hairline above every row but a section's first. */
export function Separated(props: { readonly separated: boolean; readonly children: ReactNode }) {
  return (
    <View className={props.separated ? "border-t border-border-subtle" : undefined}>
      {props.children}
    </View>
  );
}

/** Why a keys screen has nothing to show or change. */
export function KeysMessage(props: { readonly children: ReactNode }) {
  return <Text className="px-2 text-base text-foreground-muted">{props.children}</Text>;
}

/**
 * A labeled field in a keys form, with what blocks it under it. The label is drawn for the eye
 * only, so the field inside must carry it as its own accessibility label.
 */
export function KeysField(props: {
  readonly label: string;
  readonly error?: string | undefined;
  readonly hint?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-1.5 px-4 py-3">
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="text-2xs font-t3-bold tracking-[0.8px] uppercase text-foreground-muted"
      >
        {props.label}
      </Text>
      {props.children}
      {props.error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {props.error}
        </Text>
      ) : null}
      {props.hint ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {props.hint}
        </Text>
      ) : null}
    </View>
  );
}
