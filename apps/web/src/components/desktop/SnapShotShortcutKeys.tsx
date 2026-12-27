import type { SnapShotShortcut } from "@t3tools/contracts/settings";
import { snapShotShortcutKeyLabels } from "../../lib/snapShotShortcut";
import { Kbd, KbdGroup } from "../ui/kbd";

export function SnapShotShortcutKeys({
  shortcut,
  platform = navigator.platform,
}: {
  shortcut: SnapShotShortcut;
  platform?: string;
}) {
  const seenLabels = new Map<string, number>();
  return (
    <KbdGroup spaced dir="ltr">
      {snapShotShortcutKeyLabels(shortcut, platform).map((label) => {
        const seen = seenLabels.get(label) ?? 0;
        seenLabels.set(label, seen + 1);
        return (
          <Kbd variant="keycap" aria-hidden key={`${label}-${seen}`}>
            {label}
          </Kbd>
        );
      })}
    </KbdGroup>
  );
}
