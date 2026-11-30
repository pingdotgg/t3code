import { useAtomValue } from "@effect/atom-react";
import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react-native";
import { AppText } from "../../components/ui/AppText";
import { environmentThreadDetails } from "../../state/threads";

export function GenerationSpeedBadge({ thread, runId }: { thread: ScopedThreadRef; runId: RunId }) {
  const speed = useAtomValue(environmentThreadDetails.generationSpeedAtom(thread, runId));
  const gt = useGT();
  const locale = useLocale();
  if (speed === null) return null;
  const value = speed.toLocaleString(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return (
    <AppText
      accessibilityLabel={`${gt("Estimated output tokens per second")}: ${value}`}
      numberOfLines={1}
      className="self-end pt-1 pe-2 font-mono text-xs tabular-nums text-foreground-muted"
    >
      ≈{value} tok/s
    </AppText>
  );
}
