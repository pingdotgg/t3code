import { useGT } from "gt-react-native";
import { useState } from "react";
import { ControlPill } from "../../components/ui/ControlPill";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";

export function ForkQuestionLater({
  onLater,
  disabled,
}: {
  readonly onLater: (until: string) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <ControlPill
        icon="clock"
        accessibilityLabel={gt`Snooze`}
        disabled={disabled}
        onPress={() => setOpen(true)}
      />
      {open && <CustomSnoozeSheet onClose={() => setOpen(false)} onSnooze={onLater} />}
    </>
  );
}
