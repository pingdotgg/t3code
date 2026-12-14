import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";

export function ForkQuestionLater({
  onLater,
  onDismiss,
  disabled,
}: {
  readonly onLater: (until: string) => void;
  readonly onDismiss: () => Promise<unknown>;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={gt`More actions`}
        actions={[
          { id: "later", title: gt`Snooze`, image: "clock", attributes: { disabled } },
          {
            id: "dismiss",
            title: gt`Dismiss without answering`,
            attributes: { disabled, destructive: true },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (disabled) return;
          if (nativeEvent.event === "later") setOpen(true);
          if (nativeEvent.event === "dismiss") void onDismiss();
        }}
      >
        <View className="size-10 items-center justify-center">
          <SymbolView
            name="ellipsis"
            size={18}
            weight="semibold"
            tintColorClassName="accent-icon-muted"
          />
        </View>
      </Menu>
      {open && <CustomSnoozeSheet onClose={() => setOpen(false)} onSnooze={onLater} />}
    </>
  );
}
