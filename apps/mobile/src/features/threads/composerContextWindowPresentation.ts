import type { MenuAction } from "@react-native-menu/menu";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

const OVERLOADED_PERCENTAGE = 90;

function formatContextWindowTokens(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "0";
  }
  if (value < 1_000) {
    return `${Math.round(value)}`;
  }
  if (value < 10_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (value < 999_500) {
    return `${Math.round(value / 1_000)}k`;
  }
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

/** Keeps one decimal below 10% so an early, nearly empty window still reads as non-zero. */
function formatContextWindowPercentage(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  if (value < 10) {
    return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  }
  return `${Math.round(value)}%`;
}

export const COMPACT_CONTEXT_ACTION_ID = "compact-context";

/**
 * What the composer's context meter draws and what its menu lists. Native menus
 * on both platforms render only action rows, so the usage numbers ride in a
 * disabled row under the menu title.
 */
export function resolveComposerContextWindowPresentation(
  input: {
    readonly usage: {
      readonly usedTokens: number;
      readonly maxTokens: number | null;
      readonly usedPercentage: number | null;
    };
    /** Null when the provider has no /compact command. */
    readonly compact: { readonly disabledReason: string | null } | null;
  },
  resolve: MessageResolver = mSource,
) {
  const used = formatContextWindowTokens(input.usage.usedTokens);
  // Null whenever the provider did not report a window size to measure against.
  const percentage = formatContextWindowPercentage(input.usage.usedPercentage);
  const fillPercentage = Math.max(0, Math.min(100, input.usage.usedPercentage ?? 0));
  const actions: MenuAction[] = [
    {
      id: "usage",
      title:
        percentage === null
          ? resolve(msg`${{ used }} tokens`)
          : `${percentage} · ${used} / ${formatContextWindowTokens(input.usage.maxTokens)}`,
      attributes: { disabled: true },
    },
  ];
  if (input.compact !== null) {
    actions.push({
      id: COMPACT_CONTEXT_ACTION_ID,
      title: resolve(msg("Compact context")),
      image: "arrow.down.right.and.arrow.up.left",
      ...(input.compact.disabledReason === null ? {} : { subtitle: input.compact.disabledReason }),
      attributes: { disabled: input.compact.disabledReason !== null },
    });
  }
  return {
    fillPercentage,
    overloaded: fillPercentage > OVERLOADED_PERCENTAGE,
    accessibilityLabel:
      percentage === null
        ? resolve(msg`Context window ${{ used }} tokens used`)
        : resolve(msg`Context window ${{ percentage }} used`),
    actions,
  };
}
