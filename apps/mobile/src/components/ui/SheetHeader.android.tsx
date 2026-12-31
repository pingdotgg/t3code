import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppBar } from "./AppBar";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import type { SheetCloseButtonProps, SheetHeaderProps } from "./SheetHeader.types";

export function SheetCloseButton(props: SheetCloseButtonProps) {
  const gt = useGT();
  return (
    <IconButton
      icon="xmark"
      accessibilityLabel={props.accessibilityLabel ?? (props.onCancel ? gt`Cancel` : gt`Close`)}
      disabled={props.disabled}
      tintColorClassName="accent-header-foreground"
      onPress={props.onCancel ?? props.onClose}
    />
  );
}

export function SheetHeader(props: SheetHeaderProps) {
  const close = (
    <SheetCloseButton
      {...(props.onCancel ? { onCancel: props.onCancel } : { onClose: props.onClose })}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.dismissDisabled}
    />
  );
  const confirmation = props.confirm;
  const trailing =
    props.trailing || confirmation ? (
      <View className="flex-row items-center gap-2">
        {props.trailing}
        {confirmation ? (
          <Button
            label={confirmation.label}
            tone="text"
            loading={confirmation.loading}
            disabled={confirmation.disabled}
            onPress={confirmation.onPress}
          />
        ) : null}
      </View>
    ) : undefined;

  return (
    <>
      {props.dismissDisabled === undefined ? null : (
        // A sheet that can't be closed with its button can't be swiped away either.
        <NativeStackScreenOptions options={{ gestureEnabled: !props.dismissDisabled }} />
      )}
      <AppBar
        embedded
        sheet={props.presentation === "inline"}
        title={props.title}
        subtitle={props.subtitle}
        actions={props.actions}
        menus={props.menus}
        leading={props.closeOnRight ? undefined : close}
        trailing={props.closeOnRight ? close : trailing}
        hideBottomBorder
      />
    </>
  );
}
